// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';

/**
 * Who reads each secret's file in the shipped Compose stacks: the PostgreSQL container's `postgres` user, the app
 * image's `node` user, or both (the role passwords, which PostgreSQL's first start and the app both need).
 */
export type SecretReader = 'postgres' | 'app' | 'both';

/**
 * The install's bootstrap secrets. Each is given as its variable or as a file named by `<NAME>_FILE`; the image's
 * start-up scripts (`deploy/container/secret-files.sh`) apply the same rule as `readSecretFiles`.
 */
export const bootstrapSecrets = [
  { name: 'POSTGRES_PASSWORD', file: 'POSTGRES_PASSWORD_FILE', reader: 'postgres' },
  { name: 'APP_PASSWORD', file: 'APP_PASSWORD_FILE', reader: 'both' },
  { name: 'MAINTENANCE_PASSWORD', file: 'MAINTENANCE_PASSWORD_FILE', reader: 'both' },
  { name: 'APP_ENCRYPTION_KEY', file: 'APP_ENCRYPTION_KEY_FILE', reader: 'app' },
  { name: 'AUTH_SECRET', file: 'AUTH_SECRET_FILE', reader: 'app' },
  { name: 'SETUP_TOKEN', file: 'SETUP_TOKEN_FILE', reader: 'app' },
] as const satisfies readonly { name: string; file: string; reader: SecretReader }[];
export type BootstrapSecret = (typeof bootstrapSecrets)[number];

/** A secret file the process can't use. Its message names variables and paths, never a value. */
export class SecretFileError extends Error {}

/** Characters a password can hold as it is in the database URLs the image builds (RFC 3986's unreserved set). */
const urlSafe = /^[A-Za-z0-9._~-]+$/;
/**
 * What each secret's value must be for its reader to accept it, as that reader checks it: the app's database URLs
 * (built here and in `deploy/container/secret-files.sh`) insert a role password as it is, the app refuses an
 * `APP_ENCRYPTION_KEY` that isn't 64 hex characters (`parseEncryptionKey`) and an `AUTH_SECRET` under 32 characters,
 * and the setup link and wizard refuse a `SETUP_TOKEN` under 32 characters. PostgreSQL itself takes any password.
 */
export const secretValueRules: Record<BootstrapSecret['name'], { readonly accepts: (value: string) => boolean; readonly requirement: string } | undefined> = {
  POSTGRES_PASSWORD: undefined,
  APP_PASSWORD: { accepts: value => urlSafe.test(value), requirement: 'be URL-safe (letters, digits, -, ., _ and ~)' },
  MAINTENANCE_PASSWORD: { accepts: value => urlSafe.test(value), requirement: 'be URL-safe (letters, digits, -, ., _ and ~)' },
  APP_ENCRYPTION_KEY: { accepts: value => /^[a-f0-9]{64}$/i.test(value), requirement: 'be 64 hex characters' },
  AUTH_SECRET: { accepts: value => value.length >= 32, requirement: 'be at least 32 characters' },
  SETUP_TOKEN: { accepts: value => value.length >= 32, requirement: 'be at least 32 characters' },
};

export const secretFileMessages = {
  unreadable: (secret: BootstrapSecret, path: string) => `${secret.file} names a file that can't be read: ${path}. Refusing to start`,
  empty: (secret: BootstrapSecret, path: string) => `${secret.file} names an empty file: ${path}. Refusing to start`,
  conflict: (secret: BootstrapSecret) =>
    `${secret.name} is set and differs from the file ${secret.file} names; remove one of the two. Refusing to start`,
  unusable: (secret: BootstrapSecret, requirement: string) =>
    `${secret.name} must ${requirement} to make the file ${secret.file} names: correct or unset it and run the init again. Refusing to start`,
  samePath: (first: BootstrapSecret, second: BootstrapSecret, path: string) =>
    `${first.file} and ${second.file} name the same file: ${path}. Give each secret its own file. Refusing to start`,
};

/**
 * Refuses a value its reader would reject, naming the variable and never the value. A value ending in a newline is
 * read from its file without it, so it would differ from its own variable on every later run.
 */
export function assertUsableSecret(secret: BootstrapSecret, value: string): void {
  if (value.endsWith('\n')) throw new SecretFileError(secretFileMessages.unusable(secret, 'not end with a newline'));
  const rule = secretValueRules[secret.name];
  if (rule && !rule.accepts(value)) throw new SecretFileError(secretFileMessages.unusable(secret, rule.requirement));
}

/** A secret file's value: its content without trailing newlines, as the PostgreSQL image reads its own `*_FILE`. */
export function secretFileValue(secret: BootstrapSecret, path: string, content: string): string {
  const value = content.replace(/\n+$/, '');
  if (!value) throw new SecretFileError(secretFileMessages.empty(secret, path));
  return value;
}

/** Refuses a variable that is set (not empty) and differs from its file's value. */
export function assertSameSecret(secret: BootstrapSecret, given: string | undefined, value: string): void {
  if (given && given !== value) throw new SecretFileError(secretFileMessages.conflict(secret));
}

/**
 * Sets each bootstrap secret whose `<NAME>_FILE` is set from that file, for commands that start without the image's
 * entrypoint (`docker compose run --entrypoint node`, `docker compose exec`). When `DATABASE_URL` or
 * `MAINTENANCE_DATABASE_URL` is unset and its role's password came from a file, it is built from that password,
 * `PGHOST`, `PGPORT` and `POSTGRES_DB`, as the entrypoint builds it.
 */
export function readSecretFiles(env: NodeJS.ProcessEnv = process.env, read: (path: string) => string = path => readFileSync(path, 'utf8')): void {
  for (const secret of bootstrapSecrets) {
    const path = env[secret.file];
    if (!path) continue;
    let content: string;
    try { content = read(path); } catch { throw new SecretFileError(secretFileMessages.unreadable(secret, path)); }
    const value = secretFileValue(secret, path, content);
    assertSameSecret(secret, env[secret.name], value);
    env[secret.name] = value;
  }
  const database = `${env.PGHOST || 'postgres'}:${env.PGPORT || '5432'}/${env.POSTGRES_DB || 'plaingym'}`;
  if (!env.DATABASE_URL && env.APP_PASSWORD_FILE) env.DATABASE_URL = `postgres://app:${env.APP_PASSWORD}@${database}`;
  if (!env.MAINTENANCE_DATABASE_URL && env.MAINTENANCE_PASSWORD_FILE)
    env.MAINTENANCE_DATABASE_URL = `postgres://maintenance:${env.MAINTENANCE_PASSWORD}@${database}`;
}
