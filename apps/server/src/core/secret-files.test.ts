// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { setupLink } from '../areas/setup/setup.token.js';
import { authConfig } from '../infra/auth/config.js';
import { assertUsableSecret, bootstrapSecrets, readSecretFiles, SecretFileError, secretValueRules } from './secret-files.js';
import { parseEncryptionKey } from './secrets.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'plaingym-secret-files-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const file = (name: string, content: string) => {
  const path = join(directory, name).replaceAll('\\', '/');
  writeFileSync(path, content);
  return path;
};
const hexValue = 'a'.repeat(64), otherHex = 'b'.repeat(64);
const files = {
  encryption: file('app-encryption-key', hexValue + '\n\n'),
  app: file('app-password', 'app-file-password'),
  maintenance: file('maintenance-password', 'maintenance-file-password\n'),
  empty: file('empty', '\n'),
  missing: join(directory, 'missing').replaceAll('\\', '/'),
};
/** The image's shell (dash in the image and on CI). Some development machines have none. */
const shell = spawnSync('sh', ['-c', 'exit 0']).status === 0;

type Outcome = { env: Record<string, string> } | { error: string };
interface Case { name: string; env: Record<string, string>; expected: Outcome }
const cases: Case[] = [
  { name: 'reads each secret from its file, without trailing newlines, and builds both URLs', env: {
    APP_ENCRYPTION_KEY_FILE: files.encryption, APP_PASSWORD_FILE: files.app, MAINTENANCE_PASSWORD_FILE: files.maintenance,
  }, expected: { env: {
    APP_ENCRYPTION_KEY: hexValue, APP_PASSWORD: 'app-file-password', MAINTENANCE_PASSWORD: 'maintenance-file-password',
    DATABASE_URL: 'postgres://app:app-file-password@postgres:5432/plaingym',
    MAINTENANCE_DATABASE_URL: 'postgres://maintenance:maintenance-file-password@postgres:5432/plaingym',
  } } },
  { name: 'leaves variables alone without files, and builds no URL', env: { APP_ENCRYPTION_KEY: hexValue, APP_PASSWORD: 'variable' },
    expected: { env: { APP_ENCRYPTION_KEY: hexValue, APP_PASSWORD: 'variable', DATABASE_URL: '', MAINTENANCE_DATABASE_URL: '' } } },
  { name: 'accepts a variable equal to its file', env: { APP_ENCRYPTION_KEY: hexValue, APP_ENCRYPTION_KEY_FILE: files.encryption },
    expected: { env: { APP_ENCRYPTION_KEY: hexValue } } },
  { name: 'counts an empty variable as unset', env: { APP_PASSWORD: '', APP_PASSWORD_FILE: files.app },
    expected: { env: { APP_PASSWORD: 'app-file-password' } } },
  { name: 'refuses a variable that differs from its file, naming it but neither value', env: { APP_ENCRYPTION_KEY: otherHex, APP_ENCRYPTION_KEY_FILE: files.encryption },
    expected: { error: 'APP_ENCRYPTION_KEY is set and differs from the file APP_ENCRYPTION_KEY_FILE names; remove one of the two. Refusing to start' } },
  { name: 'refuses an empty file', env: { AUTH_SECRET_FILE: files.empty },
    expected: { error: `AUTH_SECRET_FILE names an empty file: ${files.empty}. Refusing to start` } },
  { name: 'refuses a missing file', env: { SETUP_TOKEN_FILE: files.missing },
    expected: { error: `SETUP_TOKEN_FILE names a file that can't be read: ${files.missing}. Refusing to start` } },
  { name: 'keeps given URLs and builds missing ones from PGHOST, PGPORT and POSTGRES_DB', env: {
    APP_PASSWORD_FILE: files.app, MAINTENANCE_PASSWORD_FILE: files.maintenance, DATABASE_URL: 'postgres://given',
    PGHOST: 'db', PGPORT: '6543', POSTGRES_DB: 'gym',
  }, expected: { env: {
    DATABASE_URL: 'postgres://given', MAINTENANCE_DATABASE_URL: 'postgres://maintenance:maintenance-file-password@db:6543/gym',
  } } },
];

function viaNode(env: Record<string, string>, names: readonly string[]): Outcome {
  const copy: NodeJS.ProcessEnv = { ...env };
  try { readSecretFiles(copy); } catch (error) {
    expect(error).toBeInstanceOf(SecretFileError);
    return { error: (error as Error).message };
  }
  return { env: Object.fromEntries(names.map(name => [name, copy[name] ?? ''])) };
}
const checked = (expected: Outcome) => 'env' in expected ? Object.keys(expected.env) : [];
/**
 * Sources the image's library as its scripts do, then prints the variables a case checks. The script is named
 * relative to the working directory, so no absolute path reaches the shell's command line.
 */
function viaShell(env: Record<string, string>, names: readonly string[]): Outcome {
  const result = spawnSync('sh', ['-c', 'set -eu; . ./secret-files.sh; for name in "$@"; do printf "%s=%s\\n" "$name" "$(printenv "$name" || true)"; done',
    'sh', ...names], { cwd: resolve(root, 'deploy/container'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  if (result.status !== 0) return { error: result.stderr.trim() };
  return { env: Object.fromEntries(result.stdout.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) };
}
const expectOutcome = (actual: Outcome, expected: Outcome) => {
  if ('error' in expected) expect(actual).toEqual(expected);
  else {
    expect(actual).not.toHaveProperty('error');
    expect(actual).toMatchObject({ env: expected.env });
  }
};

describe('bootstrap secrets given as files', () => {
  it.each(cases)('$name (maintenance entry)', ({ env, expected }) => expectOutcome(viaNode(env, checked(expected)), expected));
  it.skipIf(!shell).each(cases)('$name (image scripts)', ({ env, expected }) => expectOutcome(viaShell(env, checked(expected)), expected));
  it('never puts a value in a message', () => {
    for (const { env, expected } of cases) if ('error' in expected) {
      for (const value of [hexValue, otherHex, 'app-file-password']) expect(expected.error).not.toContain(value);
      if (shell) expect(viaShell(env, [])).toEqual(expected);
    }
  });
});

describe.skipIf(!shell)('the PostgreSQL role script', () => {
  const bin = mkdtempSync(join(tmpdir(), 'plaingym-roles-bin-'));
  afterAll(() => rmSync(bin, { recursive: true, force: true }));
  // psql reads the passwords from its environment (\getenv); the stand-in prints them instead of creating roles.
  writeFileSync(join(bin, 'psql'), '#!/bin/sh\ncat >/dev/null\nprintf "app=%s maintenance=%s\\n" "$APP_PASSWORD" "$MAINTENANCE_PASSWORD"\n');
  chmodSync(join(bin, 'psql'), 0o755);
  const roles = (env: Record<string, string>) => spawnSync('sh', ['-c', '. ./01-roles.sh'], {
    cwd: resolve(root, 'deploy/postgres'),
    env: { PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`, POSTGRES_USER: 'postgres', POSTGRES_DB: 'plaingym', ...env },
    encoding: 'utf8',
  });
  it('creates the roles with the passwords from their files', () => {
    const result = roles({ APP_PASSWORD_FILE: files.app, MAINTENANCE_PASSWORD_FILE: files.maintenance });
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe('app=app-file-password maintenance=maintenance-file-password');
  });
  it('still takes the variables alone, and a variable equal to its file', () => {
    expect(roles({ APP_PASSWORD: 'one', MAINTENANCE_PASSWORD: 'two' }).stdout.trim()).toBe('app=one maintenance=two');
    expect(roles({ APP_PASSWORD: 'app-file-password', APP_PASSWORD_FILE: files.app, MAINTENANCE_PASSWORD: 'two' }).stdout.trim())
      .toBe('app=app-file-password maintenance=two');
  });
  it.each([
    [{ APP_PASSWORD: 'other', APP_PASSWORD_FILE: files.app, MAINTENANCE_PASSWORD: 'two' },
      'APP_PASSWORD is set and differs from the file APP_PASSWORD_FILE names; remove one of the two. Refusing to start'],
    [{ APP_PASSWORD: 'one', MAINTENANCE_PASSWORD_FILE: files.empty }, `MAINTENANCE_PASSWORD_FILE names an empty file: ${files.empty}. Refusing to start`],
    [{ APP_PASSWORD_FILE: files.missing, MAINTENANCE_PASSWORD: 'two' }, `APP_PASSWORD_FILE names a file that can't be read: ${files.missing}. Refusing to start`],
  ])('refuses as the image does, creating no role (%#)', (env, message) => {
    const result = roles(env);
    expect(result.status).not.toBe(0);
    expect(result.stderr.trim()).toBe(message);
    expect(result.stdout).toBe('');
  });
});

describe('the values a secret file can be made from', () => {
  const accepts = (name: keyof typeof secretValueRules, value: string) => secretValueRules[name]?.accepts(value) ?? true;
  const readerAccepts = (check: () => unknown) => { try { check(); return true; } catch { return false; } };
  const samples = ['', 'a'.repeat(31), 'a'.repeat(32), 'A'.repeat(64), 'f'.repeat(64), 'g'.repeat(64), '0'.repeat(63), `${'0'.repeat(64)}0`, 'p@ss/w:rd#?%', 'a%41b', 'with space', 'Pass-word_1.~'];

  it.each(samples)('accepts %j where each secret\'s reader does', value => {
    expect(accepts('APP_ENCRYPTION_KEY', value)).toBe(readerAccepts(() => parseEncryptionKey(value)));
    expect(accepts('SETUP_TOKEN', value)).toBe(readerAccepts(() => setupLink('https://gym.example.org', value)));
    expect(accepts('AUTH_SECRET', value)).toBe(readerAccepts(() => authConfig({ AUTH_SECRET: value })));
    // A role password goes into the database URL as it is: one the rule accepts comes back out of that URL unchanged,
    // decoded as the database client decodes it. The rule is the documented one, stricter than the URL parser.
    const roundTrips = readerAccepts(() => {
      if (!value || decodeURIComponent(new URL(`postgres://app:${value}@postgres:5432/plaingym`).password) !== value) throw new Error('changed');
    });
    if (accepts('APP_PASSWORD', value)) expect(roundTrips).toBe(true);
    expect(accepts('APP_PASSWORD', value)).toBe(/^[A-Za-z0-9._~-]+$/.test(value));
    expect(accepts('MAINTENANCE_PASSWORD', value)).toBe(accepts('APP_PASSWORD', value));
    expect(accepts('POSTGRES_PASSWORD', value)).toBe(true);
  });

  it.each(['p@ss/w:rd#?%', 'a%41b', 'a:b', 'a/b'])('refuses a role password %j that the database URL would change', value => {
    expect(accepts('APP_PASSWORD', value)).toBe(false);
  });

  it('refuses naming the variable and its file, never the value', () => {
    const value = 'short-setup-token';
    const secret = bootstrapSecrets.find(entry => entry.name === 'SETUP_TOKEN')!;
    expect(() => assertUsableSecret(secret, value)).toThrow(new SecretFileError(
      'SETUP_TOKEN must be at least 32 characters to make the file SETUP_TOKEN_FILE names: correct or unset it and run the init again. Refusing to start'));
    expect(() => assertUsableSecret(secret, 'x'.repeat(32))).not.toThrow();
  });
});
