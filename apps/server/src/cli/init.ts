// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, fchownSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync, writeSync,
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

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'unknown error';

/**
 * Errors that clear without a change to the install's settings: a full disk, a full quota, a failed read or write; the
 * host out of memory or open files; a busy or interrupted call; a network volume that lost its server for a moment.
 */
const passingErrors = new Set([
  'ENOSPC', 'EDQUOT', 'EIO', 'ENOMEM', 'EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'EINTR', 'ESTALE', 'ETIMEDOUT',
]);
const passes = (error: unknown) => passingErrors.has(errorCode(error));
const passingFailure = (what: string, error: unknown) => new Error(`${what} (${errorCode(error)}). Run the init again once that clears`);

/**
 * The failure of a file operation, whichever step it stopped: a plain error when it clears on its own (exit 1, so the
 * host scripts try again), a refusal when the owner has to change something (a permission, a read-only mount, say).
 * An error without a code is no file error, and stays as it is.
 */
function fileFailure(what: string, error: unknown): unknown {
  if (typeof (error as NodeJS.ErrnoException | undefined)?.code !== 'string') return error;
  return passes(error) ? passingFailure(what, error) : new SecretFileError(`${what} (${errorCode(error)}). Refusing to start`);
}

function unreadable(secret: BootstrapSecret, path: string, error: unknown): Error {
  return passes(error) ? passingFailure(`The init can't read the file ${secret.file} names: ${path}`, error)
    : new SecretFileError(secretFileMessages.unreadable(secret, path));
}

function existingValue(secret: BootstrapSecret, path: string): string | undefined {
  try { lstatSync(path); } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw unreadable(secret, path, error);
  }
  let content: string;
  try { content = readFileSync(path, 'utf8'); } catch (error) { throw unreadable(secret, path, error); }
  return secretFileValue(secret, path, content);
}

/**
 * Leftovers of an init that stopped while writing, which never became the secret file. The caller holds the
 * directory's lock, so no other init is writing one now: one still running, judged stopped after a minute (a slow
 * disk, say), finds its partial files gone and stops (`tookOver`).
 */
function removePartials(path: string): void {
  const directory = dirname(path), prefix = `.${basename(path)}.`;
  let names: string[];
  try { names = readdirSync(directory); } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw fileFailure(`The init can't read the directory ${directory}`, error);
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(partialSuffix)) continue;
    const partial = join(directory, name);
    try { unlinkSync(partial); } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw fileFailure(`The init can't remove ${partial}, a stopped init's partial file`, error);
    }
  }
}

/** Makes a secret file's directory. */
function makeDirectory(directory: string): void {
  try {
    const created = mkdirSync(directory, { recursive: true });
    // The image's entrypoint runs with umask 077, which would leave a new directory to root alone: open each one it
    // made to the readers, whose files keep their own modes.
    if (created) for (let made = resolve(directory); made.length >= resolve(created).length; made = dirname(made)) chmodSync(made, 0o755);
  } catch (error) { throw fileFailure(`The init can't make the directory ${directory}`, error); }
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
    throw fileFailure(`The init can't create files in ${directory}`, error);
  }
  const token = randomBytes(16).toString('hex');
  try {
    try { writeFileSync(fd, token); } finally { closeSync(fd); }
  } catch (error) {
    try { unlinkSync(lock); } catch { /* Left for a later init to judge stopped. */ }
    throw fileFailure(`The init can't write its lock ${lock}`, error);
  }
  return token;
}

/** Removes the lock only while it holds this init's token: one a later init took over and replaced is that init's. */
function releaseLock(lock: string, token: string): void {
  if (lockHolder(lock) === token) try { unlinkSync(lock); } catch { /* Already removed. */ }
}

/**
 * An init still running whose lock another init took over, having waited on it unchanged for a minute (a slow disk,
 * say): that init makes the files and removed this one's partial files, so this one stops without linking any. Not a
 * refusal: a rerun once the other finished keeps its files.
 */
const tookOver = (directory: string) => new Error(
  `Another init took over the lock on ${directory}, having waited a minute on this one (a slow disk, say), and makes the secret files itself; ` +
  'this init stops without putting any more in place. Run the init again');

/**
 * Removes a lock judged stale, atomically: it is renamed to a name of this init's own, so of two inits that judged it
 * stale only one gets it, and then checked. It is read again just before, so a lock another init took since is left
 * alone. When what this init got is a newer lock all the same (the other init removed the stale one and took its own
 * in between), it is put back; when a third init took the place meanwhile, two inits would hold it, so this one stops
 * and the one whose lock it moved finds the third's lock in its place before it links a file, and stops too. An init
 * that took the place may also have swept the claim before it was read or put back (`sweepLockLeftovers`): then there
 * is nothing left to put back, and this init holds nothing, so it goes on to wait for the lock like any other.
 */
function removeStaleLock(lock: string, stale: string): void {
  if (lockHolder(lock) !== stale) return;
  const claimed = `${lock}.${randomBytes(6).toString('hex')}.stale`;
  try { renameSync(lock, claimed); } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw fileFailure(`The init can't remove the stale lock ${lock}`, error);
  }
  let putBack: unknown;
  if (lockHolder(claimed) !== stale) try { linkSync(claimed, lock); } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    putBack = error;
  }
  try { unlinkSync(claimed); } catch (error) {
    if (putBack === undefined && errorCode(error) !== 'ENOENT') throw fileFailure(`The init can't remove the stale lock ${claimed}`, error);
  }
  if (putBack !== undefined) {
    throw new Error(`The init moved another init's new lock ${lock} while removing a stopped one, and couldn't put it back (${errorCode(putBack)}): ` +
      'a third init has taken the place. This init stops so that only one makes the files. Run the init again');
  }
}

/**
 * Checks that a directory can hold the links each new secret file is put in place with, by linking the lock. Returns
 * false when the lock is gone (`ENOENT` while `retry`): another init judging it stale has moved it for a moment, which
 * says nothing of the mount, so the caller tries again.
 */
function checkLinks(directory: string, lock: string, retry: boolean): boolean {
  const probe = join(directory, `${lockName}.${randomBytes(6).toString('hex')}.link`);
  try { linkSync(lock, probe); } catch (error) {
    if (retry && errorCode(error) === 'ENOENT') return false;
    throw passes(error) ? passingFailure(`The init can't create files in ${directory}`, error) : noHardLinks(directory, error);
  }
  try { unlinkSync(probe); } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw fileFailure(`The init can't remove its link check ${probe}`, error);
  }
  return true;
}

/**
 * Removes what a stopped init's claim of a stale lock (`.stale`), link check (`.link`) or unfinished list of files
 * (`writePending`) left in a directory whose lock this init holds. An init still running that loses its claim this way
 * waits for the lock again (`removeStaleLock`); one that loses its unfinished list was taken over, and stops.
 */
function sweepLockLeftovers(directory: string): void {
  let names: string[];
  try { names = readdirSync(directory); } catch (error) { throw fileFailure(`The init can't read the directory ${directory}`, error); }
  for (const name of names) {
    if (!(name.startsWith(`${lockName}.`) && (name.endsWith('.stale') || name.endsWith('.link')))
      && !(name.startsWith(`${pendingName}.`) && name.endsWith(partialSuffix))) continue;
    const leftover = join(directory, name);
    try { unlinkSync(leftover); } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw fileFailure(`The init can't remove ${leftover}, which a stopped init left`, error);
    }
  }
}

/** A directory's real path, so that two spellings of it (a symlink, say) share one lock. */
function realDirectory(directory: string): string {
  try { return realpathSync.native(directory); } catch (error) { throw fileFailure(`The init can't read the directory ${directory}`, error); }
}

export interface LockOptions {
  /** Whether to check that each directory can hold hard links, which the secret files are put in place with. */
  readonly links: boolean;
  readonly sleep?: ((ms: number) => void) | undefined;
  /**
   * The tokens of locks this init let go of: one found again was put back by an init that moved it meanwhile. An init
   * that takes locks more than once passes one set to each call, which adds to it.
   */
  readonly released?: Set<string>;
}

interface HeldLocks {
  readonly release: () => void;
  /**
   * Throws `tookOver` when another init has taken over one of the locks. A lock moved away for a moment counts as still
   * held, unless `present`: then only a lock holding this init's own token does.
   */
  readonly assertHeld: (present?: boolean) => void;
}

/** How many link checks in a row may find the lock moved away before the mount is judged to lack hard links. */
const linkCheckRetries = 10;

/**
 * Makes each directory and takes its init lock (each real directory once, in one order for every init), waiting while
 * another init holds one. It never waits holding a lock: it lets go of those it took and starts over, so its own locks
 * never look stopped to another init. Once it holds every lock it removes what stopped inits left of their claims and
 * link checks. Returns the release of every lock.
 */
export function lockDirectories(directories: readonly string[], options: LockOptions): () => void {
  return takeLocks(directories, options).release;
}

function takeLocks(directories: readonly string[], options: LockOptions): HeldLocks {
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
  const released = options.released ?? new Set<string>();
  let moved = 0;
  for (;;) {
    const held: { directory: string; lock: string; token: string }[] = [];
    const release = () => {
      for (const { lock, token } of held.splice(0).reverse()) { releaseLock(lock, token); released.add(token); }
    };
    let busy: string | undefined;
    try {
      for (const { directory, lock } of locks) {
        const token = takeLock(directory, lock);
        if (token === undefined) { busy = lock; break; }
        held.push({ directory, lock, token });
        if (options.links) {
          if (!checkLinks(directory, lock, moved < linkCheckRetries)) { moved += 1; busy = lock; break; }
          moved = 0;
        }
      }
      if (busy === undefined) for (const { directory } of locks) sweepLockLeftovers(directory);
    } catch (error) { release(); throw error; }
    if (busy === undefined) {
      const own = [...held];
      return {
        release,
        assertHeld: (present = false) => {
          for (const { directory, lock, token } of own) {
            const holder = lockHolder(lock);
            if ((present || holder !== undefined) && holder !== token) throw tookOver(directory);
          }
        },
      };
    }
    release();
    const holder = lockHolder(busy);
    if (holder === undefined) continue;
    // This init's own lock, which another init moved for a moment and put back after this one let go of it.
    if (released.has(holder)) { removeStaleLock(busy, holder); continue; }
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
 * Writes the whole value to a new file beside the target, with its owner and mode, and syncs it; returns its path.
 * The caller holds the directory's lock and removed every partial file there, a stopped run's. A write that fails
 * removes its own partial file.
 */
function writePartial(secret: BootstrapSecret, path: string, value: string, options: InitOptions): string {
  const owner = secretFileOwners[secret.reader];
  const partial = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}${partialSuffix}`);
  try {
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
  } catch (error) {
    try { unlinkSync(partial); } catch { /* Never made, or left for the next init, which removes it. */ }
    throw fileFailure(`The init can't write the file ${secret.file} names: ${path}`, error);
  }
  return partial;
}

/**
 * Links a partial file into place: the link fails if the target exists, so a file is never replaced, and a stopped
 * run never leaves a partly written secret under the target's name.
 */
function linkPartial(secret: BootstrapSecret, path: string, partial: string): void {
  try { linkSync(partial, path); } catch (error) {
    // Not a refusal: a rerun keeps the file that appeared.
    if (errorCode(error) === 'EEXIST') throw new Error(`The file ${secret.file} names appeared while the init made it: ${path}. Run the init again`, { cause: error });
    // Under this init's lock only an init that took it over removes the partial file.
    if (errorCode(error) === 'ENOENT' && !exists(partial) && exists(dirname(path))) throw tookOver(dirname(path));
    // The lock's link check passed, so links work here: name what did fail (a full disk, say).
    throw fileFailure(`The init can't put the file ${secret.file} names in place: ${path}`, error);
  }
}

const exists = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };

/** Keeps a directory's new names across a power loss, where the platform can sync a directory. */
function syncDirectory(directory: string): void {
  try {
    const directoryFd = openSync(directory, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch { /* Not every platform opens a directory for syncing; each file itself is synced. */ }
}

/**
 * The names of the secret files an init is putting in place in a directory, written (and synced) before its first link
 * and removed after its last. Found by a later init, it says that a first start (or a `--regenerate`) stopped part way:
 * the files of that set already in place are new and nothing has used them yet, so the rest may be made too. A name is
 * struck out once its file is linked, so a file that was in place and then went missing is never made anew from it.
 */
const pendingName = '.gym-app-init.pending';

function pendingNames(directory: string): Set<string> {
  const pending = join(directory, pendingName);
  let content: string;
  try { content = readFileSync(pending, 'utf8'); } catch (error) {
    if (errorCode(error) === 'ENOENT') return new Set();
    throw fileFailure(`The init can't read ${pending}, which a stopped init left`, error);
  }
  return new Set(content.split('\n').filter(Boolean));
}

/** A list this init wrote, kept open to strike out each name whose file is in place. */
interface PendingList {
  readonly linked: (name: string) => void;
  readonly close: () => void;
}

/**
 * Puts the list in place whole: written and synced under a name of its own, then renamed, so an init stopped meanwhile
 * leaves the earlier list, or none, never part of one.
 */
function writePending(directory: string, names: readonly string[]): PendingList {
  const pending = join(directory, pendingName), partial = `${pending}.${randomBytes(6).toString('hex')}${partialSuffix}`;
  let open: number | undefined;
  const close = () => {
    const fd = open;
    open = undefined;
    // Each write to it was synced, so a failed close loses nothing.
    if (fd !== undefined) try { closeSync(fd); } catch { /* Closed all the same. */ }
  };
  try {
    open = openSync(partial, 'wx', 0o600);
    writeFileSync(open, names.map(name => `${name}\n`).join(''));
    fsyncSync(open);
    renameSync(partial, pending);
  } catch (error) {
    // Under this init's lock only an init that took it over removes the unfinished list.
    const swept = open !== undefined && errorCode(error) === 'ENOENT' && !exists(partial) && exists(directory);
    close();
    try { unlinkSync(partial); } catch { /* Never made, or left for the next init, which removes it. */ }
    throw swept ? tookOver(directory) : fileFailure(`The init can't write ${pending}`, error);
  }
  syncDirectory(directory);
  return {
    // One byte written over the name's first: it needs no space on a full disk, can't stop half way, and leaves a name
    // with a slash, which no file has. It goes to this init's own list, never to one an init that took over put in place.
    linked: name => {
      const offset = Buffer.byteLength(names.slice(0, names.indexOf(name)).map(before => `${before}\n`).join(''));
      try {
        writeSync(open!, '/', offset);
        fsyncSync(open!);
      } catch (error) { throw fileFailure(`The init can't write ${pending}`, error); }
    },
    close,
  };
}

function removePending(directory: string): void {
  const pending = join(directory, pendingName);
  try { unlinkSync(pending); } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw fileFailure(`The init can't remove ${pending}`, error);
    return;
  }
  // Else a power loss could bring the list back beside files the install already uses.
  syncDirectory(directory);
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
 * new role password doesn't match PostgreSQL's). The same when every file is gone but an earlier start made them
 * (`earlierStart`): their volume was lost or emptied, and the database may still be there. A variable that seeds the
 * file, `--regenerate`, or a stopped init's list of the files it was putting in place (`allowed`) allows it.
 */
function refuseNewValues(plan: Plan, marker: string | undefined, allowed: (entry: Plan[number]) => boolean): void {
  const allGone = !plan.some(entry => entry.existing !== undefined);
  if (allGone && marker === undefined) return;
  const refused = plan.filter(entry => entry.existing === undefined && !entry.given && !allowed(entry));
  if (!refused.length) return;
  const missing = refused.map(({ secret, path }) => `The file ${secret.file} names is missing: ${path}.`).join(' ');
  const override = `run the init with ${refused.map(({ secret }) => `--regenerate ${secret.name}`).join(' ')} ` +
    `(or INIT_REGENERATE=${refused.map(({ secret }) => secret.name).join(',')}). Refusing to start`;
  throw new SecretFileError(allGone
    ? `${missing} Every secret file is gone, though an earlier start made them (${marker} is still there), so the volume that held them was ` +
      'lost or emptied. New ones can\'t open this install\'s database or the settings stored in it. Put the files back from a copy, or restore ' +
      'the gym from a backup, with its backup private key, on a new install (docs/install-nas.md, "Backups"). ' +
      `Only when there is nothing to keep, to make new values, ${override}`
    : `${missing} The other secret files exist, so this install already uses the value it held, and a new one would not match it. ` +
      `Restore the file from where you keep a copy, or, to make a new value, ${override}`);
}

/**
 * The sign that an earlier start had put every secret file in place: the origin check's value, which `runInit` makes
 * only after them and which lives outside their volume. It is no secret, and its content doesn't matter here. Undefined
 * when there is none, or when the install has no origin check.
 */
function earlierStart(env: NodeJS.ProcessEnv): string | undefined {
  const marker = env.PLAINGYM_ORIGIN_NONCE_FILE;
  if (!marker) return undefined;
  try { lstatSync(marker); } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw fileFailure(`The init can't read the file PLAINGYM_ORIGIN_NONCE_FILE names: ${marker}`, error);
  }
  return marker;
}

/**
 * The one-shot init: for each bootstrap secret whose `<NAME>_FILE` is set, keeps an existing file unchanged, or
 * creates a missing one from the variable when it is set, else from 32 random bytes; once another of the files exists,
 * or an earlier start made them all, only for a secret `--regenerate` names, or one a stopped init was making.
 * Everything is checked before the first file is written, and every new file is written and synced before the first is
 * linked into place, so a run that fails before the links leaves none, and one stopped among them leaves the list that
 * lets the next run make the rest.
 * Returns one line per secret (variable names and paths, never a value).
 */
export function initSecretFiles(env: NodeJS.ProcessEnv, options: InitOptions): string[] {
  const configured = bootstrapSecrets.filter(secret => env[secret.file]);
  if (!configured.length) throw new SecretFileError('Set the <NAME>_FILE variable of each secret the init should create');
  const regenerate = regeneratedSecrets(env, options);
  const first = planSecretFiles(env, configured);
  const missing = first.filter(entry => entry.existing === undefined);
  if (missing.length && !options.root)
    throw new SecretFileError(`Run the init as root (user 0) so each new file belongs to the user that reads it: ${missing.map(entry => entry.secret.file).join(', ')}`);
  // A run without root changes nothing, so it leaves a stopped init's list to the next run as root.
  let directories = options.root ? directoriesToLock(first) : [];
  if (!directories.length) return first.map(({ secret, path }) => `kept ${secret.file} ${path}`);
  // Another init may be making the same files: each directory's lock lets one at a time plan again and write. Whether
  // a missing file is new to the install is decided under the lock too, never from another init's files half made.
  const released = new Set<string>();
  for (;;) {
    const locks = takeLocks(directories, { links: true, sleep: options.sleep, released });
    try {
      const plan = planSecretFiles(env, configured);
      // A file removed since the first plan may be in a directory this init hasn't locked: lock it too and plan again.
      const locked = new Set(directories.map(realDirectory));
      const more = directoriesToLock(plan).filter(directory => !locked.has(realOrResolved(directory)));
      if (more.length) { directories = [...directories, ...more]; continue; }
      return makeSecretFiles(plan, directories, regenerate, earlierStart(env), locks, options);
    } finally { locks.release(); }
  }
}

type Plan = ReturnType<typeof planSecretFiles>;

const realOrResolved = (directory: string) => { try { return realpathSync.native(directory); } catch { return resolve(directory); } };

/** The directories of the missing files, and those holding a stopped init's list, which only its lock may change. */
function directoriesToLock(plan: Plan): string[] {
  return [...new Set(plan.filter(({ path, existing }) => existing === undefined || exists(join(dirname(path), pendingName))).map(({ path }) => dirname(path)))];
}

/** Makes the missing files of a plan made under the lock of every directory in `directories`. */
function makeSecretFiles(
  plan: Plan, directories: readonly string[], regenerate: ReadonlySet<string>, marker: string | undefined, locks: HeldLocks, options: InitOptions,
): string[] {
  const pending = new Map<string, Set<string>>();
  const pendingIn = (directory: string) => {
    const real = realDirectory(directory);
    if (!pending.has(real)) pending.set(real, pendingNames(directory));
    return pending.get(real)!;
  };
  refuseNewValues(plan, marker, ({ secret, path }) => regenerate.has(secret.name) || pendingIn(dirname(path)).has(basename(path)));
  const locked = new Set(directories.map(realDirectory));
  for (const { path } of plan) if (locked.has(realDirectory(dirname(path)))) removePartials(path);
  const made = plan.filter(entry => entry.existing === undefined).map(entry => ({ ...entry, value: entry.given || generate() }));
  const partials: string[] = [], lists = new Map<string, PendingList>();
  try {
    for (const { secret, path, value } of made) partials.push(writePartial(secret, path, value, options));
    // Every partial file is written and synced: list them, then link each into place.
    locks.assertHeld();
    const names = new Map<string, { directory: string; names: string[] }>();
    for (const { path } of made) {
      const real = realDirectory(dirname(path));
      if (!names.has(real)) names.set(real, { directory: dirname(path), names: [] });
      names.get(real)!.names.push(basename(path));
    }
    for (const [real, { directory, names: listed }] of names) lists.set(real, writePending(directory, listed));
    // The list lets a later init make these files without --regenerate, so it stays only while this init still holds
    // every lock: once one is gone, an init that took over may have made the files and finished, and the install uses them.
    try { locks.assertHeld(true); } catch (error) {
      for (const { directory } of names.values()) try { removePending(directory); } catch { /* The next init as root removes it. */ }
      throw error;
    }
    made.forEach(({ secret, path }, index) => {
      const directory = dirname(path), partial = partials[index]!;
      locks.assertHeld();
      linkPartial(secret, path, partial);
      // The new name first: after a power loss, a name struck out beside a file that never lasted would be refused.
      syncDirectory(directory);
      lists.get(realDirectory(directory))!.linked(basename(path));
      // Gone already only if another init judged this one stopped and removed it.
      try { unlinkSync(partial); } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw fileFailure(`The init can't remove its partial file ${partial}`, error);
      }
    });
  } catch (error) {
    for (const partial of partials) try { unlinkSync(partial); } catch { /* Linked and removed, or left for the next init. */ }
    throw error;
  } finally { for (const list of lists.values()) list.close(); }
  for (const directory of directories) removePending(directory);
  return plan.map(({ secret, path, given, existing }) => {
    if (existing !== undefined) return `kept ${secret.file} ${path}`;
    return given ? `seeded ${secret.file} ${path} from ${secret.name}` : `generated ${secret.file} ${path}`;
  });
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

/** Exit status `runInit` returns for a `SecretFileError` refusal, distinct from any other failure (1) and bad usage (2). */
export const initRefusalStatus = 3;

/**
 * `gym-app init`: checks the HTTPS route when `HTTPS_ROUTE` is set, prints what it did with each file, then the setup
 * link. With `PLAINGYM_ORIGIN_NONCE_FILE` set it also keeps or makes the origin check's files, and leaves the link to
 * `gym-app init --setup-link`, which prints it once the gym's address reaches this install. Returns the exit status:
 * 0 on success, `initRefusalStatus` (3) on a `SecretFileError` refusal, which the owner has to resolve, and 1 on any
 * other failure, one that clears on its own (a full disk, say) among them.
 */
export function runInit(options: InitOptions, io: Io, env: NodeJS.ProcessEnv = process.env): number {
  try {
    const route = checkRoute(env);
    for (const line of initSecretFiles(env, options)) io.stdout(line);
    // Only after every secret file is in place: the origin check's value is also the sign of that (`earlierStart`).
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
