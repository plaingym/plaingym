// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapSecrets } from '../core/secret-files.js';
import { initSecretFiles, runInit, secretFileOwners } from './init.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'plaingym-init-')); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const path = (name: string) => join(directory, 'secrets', name);
/** Every secret as a file, as a Compose install names them. */
const fileEnv = (): NodeJS.ProcessEnv => Object.fromEntries(bootstrapSecrets.map(secret => [secret.file, path(secret.name.toLowerCase())]));
const read = (name: string) => readFileSync(path(name), 'utf8');
const snapshot = () => Object.fromEntries(readdirSync(join(directory, 'secrets')).map(name => [name, { content: read(name), mtime: statSync(path(name)).mtimeMs }]));
const run = (env: NodeJS.ProcessEnv, root = true) => {
  const io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
  const status = runInit({ root, chown: vi.fn() }, io, { GYM_HOSTNAME: 'gym.example.org', ...env });
  return { status, stdout: io.stdout.mock.calls.map(([line]) => line), stderr: io.stderr.mock.calls.map(([line]) => line) };
};

describe('gym-app init', () => {
  it('generates each missing secret as 64 random hex characters and prints the setup link', () => {
    const env = fileEnv(), result = run(env);
    expect(result.status).toBe(0);
    const values = bootstrapSecrets.map(secret => read(secret.name.toLowerCase()));
    for (const value of values) expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(values).size).toBe(values.length);
    expect(result.stdout).toEqual([
      ...bootstrapSecrets.map(secret => `generated ${secret.file} ${env[secret.file]}`),
      `Setup link: https://gym.example.org/setup#token=${read('setup_token')}`,
    ]);
    // Only the setup link carries a value.
    for (const line of result.stdout.slice(0, -1)) for (const value of values) expect(line).not.toContain(value);
  });

  it('gives each new file to the user that reads it', () => {
    const chown = vi.fn();
    initSecretFiles(fileEnv(), { root: true, chown });
    expect(chown.mock.calls.map(([, uid, gid]) => [uid, gid])).toEqual([[999, 999], [1000, 999], [1000, 999], [1000, 1000], [1000, 1000], [1000, 1000]]);
    if (process.platform !== 'win32') {
      expect(statSync(path('postgres_password')).mode & 0o777).toBe(secretFileOwners.postgres.mode);
      expect(statSync(path('app_password')).mode & 0o777).toBe(0o640);
      expect(statSync(path('app_encryption_key')).mode & 0o777).toBe(0o600);
    }
  });

  it.skipIf(process.platform === 'win32')('opens each directory it makes to the readers, under the entrypoint\'s umask', () => {
    const env = fileEnv();
    env.SETUP_TOKEN_FILE = join(directory, 'secrets', 'nested', 'setup_token');
    const previous = process.umask(0o077);
    try { expect(run(env).status).toBe(0); } finally { process.umask(previous); }
    expect(statSync(join(directory, 'secrets')).mode & 0o777).toBe(0o755);
    expect(statSync(join(directory, 'secrets', 'nested')).mode & 0o777).toBe(0o755);
    expect(statSync(env.SETUP_TOKEN_FILE).mode & 0o777).toBe(0o600);
  });

  it('seeds a missing file from its variable', () => {
    const env: NodeJS.ProcessEnv = { ...fileEnv(), APP_ENCRYPTION_KEY: 'c'.repeat(64), SETUP_TOKEN: 'given-setup-token-of-at-least-32-characters' };
    const result = run(env);
    expect(result.status).toBe(0);
    expect(read('app_encryption_key')).toBe('c'.repeat(64));
    expect(result.stdout).toContain(`seeded APP_ENCRYPTION_KEY_FILE ${env.APP_ENCRYPTION_KEY_FILE} from APP_ENCRYPTION_KEY`);
    expect(result.stdout.at(-1)).toBe('Setup link: https://gym.example.org/setup#token=given-setup-token-of-at-least-32-characters');
    expect(result.stdout.join('\n')).not.toContain('c'.repeat(64));
  });

  it('leaves every file unchanged when run again, with or without the same variables', () => {
    const env = fileEnv();
    expect(run(env).status).toBe(0);
    const before = snapshot();
    const again = run(env);
    expect(again.status).toBe(0);
    expect(again.stdout.slice(0, -1)).toEqual(bootstrapSecrets.map(secret => `kept ${secret.file} ${env[secret.file]}`));
    expect(run({ ...env, AUTH_SECRET: read('auth_secret') }).status).toBe(0);
    // A run without root keeps files too: it only needs root to create one.
    expect(run(env, false).status).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  it('refuses a variable that differs from an existing file before writing anything, naming it but neither value', () => {
    const env = fileEnv();
    expect(run({ AUTH_SECRET_FILE: env.AUTH_SECRET_FILE, SETUP_TOKEN: 'x'.repeat(40) }).status).toBe(0);
    const before = snapshot();
    const result = run({ ...env, AUTH_SECRET: 'd'.repeat(64) });
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual(['AUTH_SECRET is set and differs from the file AUTH_SECRET_FILE names; remove one of the two. Refusing to start']);
    expect(result.stdout).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it('refuses to create files without root, creating none', () => {
    const result = run(fileEnv(), false);
    expect(result.status).toBe(1);
    expect(result.stderr[0]).toMatch(/^Run the init as root \(user 0\)/);
    expect(() => readdirSync(join(directory, 'secrets'))).toThrow();
  });

  it('refuses an empty existing file, and a run with no file named', () => {
    const env = fileEnv();
    expect(run({ SETUP_TOKEN_FILE: env.SETUP_TOKEN_FILE }).status).toBe(0);
    writeFileSync(env.SETUP_TOKEN_FILE!, '\n');
    expect(run(env).stderr).toEqual([`SETUP_TOKEN_FILE names an empty file: ${env.SETUP_TOKEN_FILE}. Refusing to start`]);
    expect(run({}).stderr).toEqual(['Set the <NAME>_FILE variable of each secret the init should create']);
  });

  it('removes a stopped run\'s partial file and never leaves one', () => {
    const env = fileEnv();
    expect(run({ SETUP_TOKEN_FILE: env.SETUP_TOKEN_FILE }).status).toBe(0);
    writeFileSync(join(directory, 'secrets', '.auth_secret.0123456789ab.partial'), 'half');
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('writes the files but fails without an address for the setup link', () => {
    const io = { stdout: vi.fn(), stderr: vi.fn() };
    expect(runInit({ root: true, chown: vi.fn() }, io, fileEnv())).toBe(1);
    expect(io.stderr).toHaveBeenCalledWith('Set GYM_HOSTNAME or PUBLIC_ORIGIN to print the setup link');
    expect(read('setup_token')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails without a setup token rather than print a link that cannot work', () => {
    const result = run({ AUTH_SECRET_FILE: fileEnv().AUTH_SECRET_FILE });
    expect(result.status).toBe(1);
    expect(result.stdout).toEqual([`generated AUTH_SECRET_FILE ${path('auth_secret')}`]);
    expect(result.stderr).toEqual(['Set SETUP_TOKEN_FILE or SETUP_TOKEN to print the setup link']);
  });
});
