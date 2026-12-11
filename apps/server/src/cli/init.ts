// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, fchownSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  assertSameSecret, bootstrapSecrets, SecretFileError, secretFileMessages, secretFileValue, type BootstrapSecret, type SecretReader,
} from '../core/secret-files.js';
import { setupLink } from '../areas/setup/setup.token.js';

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

/** Leftovers of an init that stopped while writing, which never became the secret file. */
function removePartials(path: string): void {
  let names: string[];
  try { names = readdirSync(dirname(path)); } catch { return; }
  const prefix = `.${basename(path)}.`;
  for (const name of names) if (name.startsWith(prefix) && name.endsWith(partialSuffix)) unlinkSync(join(dirname(path), name));
}

/**
 * Writes the whole value to a new file beside the target, then links it into place: the link fails if the target
 * exists, so a file is never replaced, and a stopped run never leaves a partly written secret under the target's name.
 */
function createSecretFile(path: string, value: string, reader: SecretReader, options: InitOptions): void {
  const directory = dirname(path);
  const created = mkdirSync(directory, { recursive: true });
  // The image's entrypoint runs with umask 077, which would leave a new directory to root alone: open each one it
  // made to the readers, whose files keep their own modes.
  if (created) for (let made = resolve(directory); made.length >= resolve(created).length; made = dirname(made)) chmodSync(made, 0o755);
  removePartials(path);
  const owner = secretFileOwners[reader];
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
  try { linkSync(partial, path); } finally { unlinkSync(partial); }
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
  const plan = configured.map(secret => {
    const path = env[secret.file]!, given = env[secret.name], existing = existingValue(secret, path);
    if (existing !== undefined) assertSameSecret(secret, given, existing);
    return { secret, path, given, existing };
  });
  const missing = plan.filter(entry => entry.existing === undefined);
  if (missing.length && !options.root)
    throw new SecretFileError(`Run the init as root (user 0) so each new file belongs to the user that reads it: ${missing.map(entry => entry.secret.file).join(', ')}`);
  return plan.map(({ secret, path, given, existing }) => {
    if (existing !== undefined) return `kept ${secret.file} ${path}`;
    createSecretFile(path, given || generate(), secret.reader, options);
    return given ? `seeded ${secret.file} ${path} from ${secret.name}` : `generated ${secret.file} ${path}`;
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

/** `gym-app init`: prints what it did with each file, then the setup link. Returns the exit status. */
export function runInit(options: InitOptions, io: { stdout(line: string): void; stderr(line: string): void }, env: NodeJS.ProcessEnv = process.env): number {
  try {
    for (const line of initSecretFiles(env, options)) io.stdout(line);
    io.stdout(`Setup link: ${initSetupLink(env)}`);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : 'The init failed');
    return 1;
  }
}
