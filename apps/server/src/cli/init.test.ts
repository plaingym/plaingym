// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import {
  cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapSecrets } from '../core/secret-files.js';
import { initRefusalStatus, initSecretFiles, runInit, secretFileOwners } from './init.js';

/**
 * A link error the next links raise, as on a mount without hard links, or (`afterCheck`) only once the lock's link
 * check passed; and what happens just before a rename (`beforeRename`), as another init would do it. `beforeFile` runs
 * before each step on a file, with the path the file was opened at: it can raise an error or keep a copy of the files.
 */
type FileStep = 'mkdir' | 'open' | 'write' | 'strike' | 'sync' | 'unlink';
const links = vi.hoisted(() => ({
  failure: undefined as string | undefined, afterCheck: false, beforeRename: undefined as ((from: string) => void) | undefined,
  beforeLink: undefined as ((existing: string, target: string) => void) | undefined,
  beforeRead: undefined as ((path: string) => void) | undefined,
  beforeFile: undefined as ((step: FileStep, path: string) => void) | undefined,
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const opened = new Map<number, string>();
  const before = (step: FileStep, target: unknown) => {
    const path = typeof target === 'number' ? opened.get(target) : target;
    if (typeof path === 'string') links.beforeFile?.(step, path);
  };
  return {
    ...fs,
    mkdirSync: ((...args: Parameters<typeof fs.mkdirSync>) => { before('mkdir', args[0]); return fs.mkdirSync(...args); }) as typeof fs.mkdirSync,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      before('open', args[0]);
      const fd = fs.openSync(...args);
      opened.set(fd, String(args[0]));
      return fd;
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (typeof args[0] === 'number') before('write', args[0]);
      fs.writeFileSync(...args);
    },
    writeSync: ((...args: Parameters<typeof fs.writeSync>) => { before('strike', args[0]); return fs.writeSync(...args); }) as typeof fs.writeSync,
    fsyncSync: (fd: number) => { before('sync', fd); fs.fsyncSync(fd); },
    unlinkSync: (path: string) => { before('unlink', path); fs.unlinkSync(path); },
    linkSync: (existing: string, target: string) => {
      links.beforeLink?.(existing, target);
      if (links.failure && !(links.afterCheck && target.endsWith('.link')))
        throw Object.assign(new Error(`${links.failure}: operation not supported, link`), { code: links.failure });
      fs.linkSync(existing, target);
    },
    renameSync: (from: string, to: string) => {
      links.beforeRename?.(from);
      fs.renameSync(from, to);
    },
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      if (typeof args[0] === 'string') links.beforeRead?.(args[0]);
      return fs.readFileSync(...args);
    }) as typeof fs.readFileSync,
  };
});

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'plaingym-init-')); });
afterEach(() => {
  links.failure = undefined;
  links.afterCheck = false;
  links.beforeRename = undefined;
  links.beforeLink = undefined;
  links.beforeRead = undefined;
  links.beforeFile = undefined;
  rmSync(directory, { recursive: true, force: true });
});

const path = (name: string) => join(directory, 'secrets', name);
/** Every secret as a file, as a Compose install names them. */
const fileEnv = (): NodeJS.ProcessEnv => Object.fromEntries(bootstrapSecrets.map(secret => [secret.file, path(secret.name.toLowerCase())]));
const read = (name: string) => readFileSync(path(name), 'utf8');
const snapshot = () => Object.fromEntries(readdirSync(join(directory, 'secrets')).map(name => [name, { content: read(name), mtime: statSync(path(name)).mtimeMs }]));
const lock = () => join(directory, 'secrets', '.gym-app-init.lock');
const tookOver = (locked: string) => `Another init took over the lock on ${locked}, having waited a minute on this one (a slow disk, say), ` +
  'and makes the secret files itself; this init stops without putting any more in place. Run the init again';
const run = (env: NodeJS.ProcessEnv, root = true, sleep: (ms: number) => void = () => { throw new Error('The init waited'); }) => {
  const io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
  const status = runInit({ root, chown: vi.fn(), sleep }, io, { GYM_HOSTNAME: 'gym.example.org', ...env });
  return { status, stdout: io.stdout.mock.calls.map(([line]) => line), stderr: io.stderr.mock.calls.map(([line]) => line) };
};
const fileNames = bootstrapSecrets.map(secret => secret.name.toLowerCase());
const pending = () => join(directory, 'secrets', '.gym-app-init.pending');
const isList = (path: string) => path.startsWith(pending());
const failWith = (code: string) => Object.assign(new Error(`${code}: raised by the test`), { code });
/** Leaves the files as an init killed at the first step `at` matches leaves them, with its lock and its partial files. */
const killAt = (env: NodeJS.ProcessEnv, at: (step: FileStep, path: string) => boolean) => {
  const secrets = join(directory, 'secrets'), killed = join(directory, 'killed');
  links.beforeFile = (step, path) => { if (!existsSync(killed) && at(step, path)) cpSync(secrets, killed, { recursive: true }); };
  expect(run(env).status).toBe(0);
  links.beforeFile = undefined;
  expect(existsSync(killed)).toBe(true);
  rmSync(secrets, { recursive: true });
  cpSync(killed, secrets, { recursive: true });
  rmSync(killed, { recursive: true });
};
/** Waits without a clock, as a run after a killed one does for that one's lock. */
const waits = () => {};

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
    expect(result.status).toBe(initRefusalStatus);
    expect(result.stderr).toEqual(['AUTH_SECRET is set and differs from the file AUTH_SECRET_FILE names; remove one of the two. Refusing to start']);
    expect(result.stdout).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it('refuses to create files without root, creating none', () => {
    const result = run(fileEnv(), false);
    expect(result.status).toBe(initRefusalStatus);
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

  it('removes every partial file a stopped run left, however recent, and never leaves its own', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    const stopped = join(directory, 'secrets', '.auth_secret.0123456789ab.partial'), recent = join(directory, 'secrets', '.app_password.0123456789ab.partial');
    writeFileSync(stopped, 'half');
    writeFileSync(recent, 'half');
    const old = (Date.now() - 2 * 60_000) / 1000;
    utimesSync(stopped, old, old);
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('writes the files but fails without an address for the setup link', () => {
    const io = { stdout: vi.fn(), stderr: vi.fn() };
    expect(runInit({ root: true, chown: vi.fn() }, io, fileEnv())).toBe(initRefusalStatus);
    expect(io.stderr).toHaveBeenCalledWith('Set GYM_HOSTNAME or PUBLIC_ORIGIN to print the setup link');
    expect(read('setup_token')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails without a setup token rather than print a link that cannot work', () => {
    const result = run({ AUTH_SECRET_FILE: fileEnv().AUTH_SECRET_FILE });
    expect(result.status).toBe(initRefusalStatus);
    expect(result.stdout).toEqual([`generated AUTH_SECRET_FILE ${path('auth_secret')}`]);
    expect(result.stderr).toEqual(['Set SETUP_TOKEN_FILE or SETUP_TOKEN to print the setup link']);
  });

  it.each([
    ['SETUP_TOKEN', 's'.repeat(31), 'be at least 32 characters', 's'.repeat(32)],
    ['APP_ENCRYPTION_KEY', 'g'.repeat(64), 'be 64 hex characters', 'C'.repeat(64)],
    ['APP_ENCRYPTION_KEY', 'c'.repeat(63), 'be 64 hex characters', 'c'.repeat(64)],
    ['AUTH_SECRET', 'a'.repeat(31), 'be at least 32 characters', 'a'.repeat(32)],
    ['APP_PASSWORD', 'pass@word/one', 'be URL-safe (letters, digits, -, ., _ and ~)', 'Pass-word_1.~'],
    ['MAINTENANCE_PASSWORD', 'with space', 'be URL-safe (letters, digits, -, ., _ and ~)', 'without-space'],
    // Read back without the newline, so a 31-character value would pass as 32 and then differ from its variable.
    ['AUTH_SECRET', `${'a'.repeat(31)}\n`, 'not end with a newline', 'a'.repeat(32)],
    ['POSTGRES_PASSWORD', 'any password\n', 'not end with a newline', 'any password'],
  ])('refuses to seed %s from a value its reader rejects, writing nothing, and seeds it once corrected', (name, value, requirement, corrected) => {
    const env = fileEnv();
    const result = run({ ...env, [name]: value });
    expect(result.status).toBe(initRefusalStatus);
    expect(result.stderr).toEqual([
      `${name} must ${requirement} to make the file ${name}_FILE names: correct or unset it and run the init again. Refusing to start`,
    ]);
    expect(result.stdout).toEqual([]);
    expect(existsSync(join(directory, 'secrets'))).toBe(false);
    const again = run({ ...env, [name]: corrected });
    expect(again.status).toBe(0);
    expect(read(name.toLowerCase())).toBe(corrected);
    expect(again.stdout).toContain(`seeded ${name}_FILE ${env[`${name}_FILE`]} from ${name}`);
  });

  it('refuses two secrets on one file, whether new, spelled another way or linked, writing nothing', () => {
    const env = fileEnv();
    const shared = run({ ...env, MAINTENANCE_PASSWORD_FILE: env.APP_PASSWORD_FILE });
    expect(shared.status).toBe(initRefusalStatus);
    expect(shared.stderr).toEqual([
      `APP_PASSWORD_FILE and MAINTENANCE_PASSWORD_FILE name the same file: ${env.APP_PASSWORD_FILE}. Give each secret its own file. Refusing to start`,
    ]);
    expect(existsSync(join(directory, 'secrets'))).toBe(false);
    const respelled = join(directory, 'secrets', '.', 'app_password');
    expect(run({ ...env, MAINTENANCE_PASSWORD_FILE: respelled }).stderr[0]).toMatch(/^APP_PASSWORD_FILE and MAINTENANCE_PASSWORD_FILE name the same file/);
    // A rerun of a set whose two files are one file (another name linked to it) never lets both roles share it.
    expect(run(env).status).toBe(0);
    const before = snapshot();
    const linked = join(directory, 'app_password_link');
    linkSync(env.APP_PASSWORD_FILE!, linked);
    expect(run({ ...env, MAINTENANCE_PASSWORD_FILE: linked }).stderr).toEqual([
      `APP_PASSWORD_FILE and MAINTENANCE_PASSWORD_FILE name the same file: ${linked}. Give each secret its own file. Refusing to start`,
    ]);
    expect(snapshot()).toEqual(before);
  });

  it('names a mount without hard links, leaving no file, partial or lock, and works once the files can be linked', () => {
    const env = fileEnv();
    links.failure = 'EPERM';
    const result = run(env);
    expect(result.status).toBe(initRefusalStatus);
    expect(result.stderr).toEqual([
      `The directory ${join(directory, 'secrets')} doesn't support hard links (EPERM), which the init needs to put each secret file in place whole; ` +
      'some SMB and CIFS mounts lack them. Keep the secret files on a named volume or a local disk. Refusing to start',
    ]);
    expect(result.stdout).toEqual([]);
    expect(readdirSync(join(directory, 'secrets'))).toEqual([]);
    links.failure = undefined;
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('names the file and the error when a link fails once the directory passed its link check', () => {
    const env = fileEnv();
    links.failure = 'ENOSPC';
    links.afterCheck = true;
    const result = run(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([
      `The init can't put the file ${bootstrapSecrets[0].file} names in place: ${env[bootstrapSecrets[0].file]} (ENOSPC). Run the init again once that clears`,
    ]);
    // No secret file and no partial file: only the list of the files it was putting in place.
    expect(readdirSync(join(directory, 'secrets'))).toEqual(['.gym-app-init.pending']);
    links.failure = undefined;
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('writes every file before linking any, so a link failing on the third leaves a set the next run completes', () => {
    const env = fileEnv(), third = env[bootstrapSecrets[2].file]!;
    const partials: string[] = [];
    links.beforeLink = (existing, target) => {
      if (!existing.endsWith('.partial')) return;
      // Every partial file is there before the first link.
      if (!partials.length) partials.push(...readdirSync(join(directory, 'secrets')).filter(name => name.endsWith('.partial')));
      if (target === third) throw Object.assign(new Error('EIO: i/o error, link'), { code: 'EIO' });
    };
    const failed = run(env);
    expect(partials).toHaveLength(bootstrapSecrets.length);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toEqual([`The init can't put the file ${bootstrapSecrets[2].file} names in place: ${third} (EIO). Run the init again once that clears`]);
    const linked = bootstrapSecrets.slice(0, 2).map(secret => secret.name.toLowerCase());
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(['.gym-app-init.pending', ...linked].sort());
    const before = snapshot();
    links.beforeLink = undefined;
    // The rerun needs no INIT_REGENERATE: the two files are new, and it keeps them.
    const rerun = run(env);
    expect(rerun.status).toBe(0);
    expect(rerun.stdout.slice(0, -1)).toEqual(bootstrapSecrets.map((secret, index) => `${index < 2 ? 'kept' : 'generated'} ${secret.file} ${env[secret.file]}`));
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
    for (const name of linked) expect(snapshot()[name]).toEqual(before[name]);
    // With the list gone, a missing file is refused again.
    rmSync(env.APP_PASSWORD_FILE!);
    expect(run(env).stderr[0]).toMatch(/^The file APP_PASSWORD_FILE names is missing: /);
  });

  it('completes the set of a first start stopped among its links, and only the files that start was making', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    // A first start killed after two links: two files, the partial files of the rest, and its list without AUTH_SECRET.
    writeFileSync(path('postgres_password'), 'a'.repeat(64));
    writeFileSync(path('app_password'), 'b'.repeat(64));
    writeFileSync(join(directory, 'secrets', '.setup_token.0123456789ab.partial'), 'c'.repeat(64));
    const listed = bootstrapSecrets.map(secret => secret.name.toLowerCase()).filter(name => name !== 'auth_secret');
    writeFileSync(join(directory, 'secrets', '.gym-app-init.pending'), `${listed.join('\n')}\n`);
    const refused = run(env);
    expect(refused.status).toBe(initRefusalStatus);
    expect(refused.stderr[0]).toMatch(/^The file AUTH_SECRET_FILE names is missing: /);
    expect(run({ ...env, INIT_REGENERATE: 'AUTH_SECRET' }).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
    expect(read('postgres_password')).toBe('a'.repeat(64));
    expect(read('setup_token')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('removes a stopped init\'s list once every file is in place, so a file lost later is refused', () => {
    const env = fileEnv();
    expect(run(env).status).toBe(0);
    // Stopped after its last link, before removing its list.
    writeFileSync(join(directory, 'secrets', '.gym-app-init.pending'), 'app_password\n');
    expect(run(env, false).status).toBe(0);
    expect(existsSync(join(directory, 'secrets', '.gym-app-init.pending'))).toBe(true);
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
    rmSync(env.APP_PASSWORD_FILE!);
    expect(run(env).stderr[0]).toMatch(/^The file APP_PASSWORD_FILE names is missing: /);
  });

  it('stops, naming the takeover, when another init removed its partial file', () => {
    const env = fileEnv();
    links.beforeLink = existing => {
      // An init that judged this one stopped took over its lock and removed its partial file.
      if (existing.endsWith('.partial')) rmSync(existing);
    };
    const result = run(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([tookOver(join(directory, 'secrets'))]);
    expect(readdirSync(join(directory, 'secrets'))).toEqual(['.gym-app-init.pending']);
  });

  it('waits while another init holds the lock, then keeps the files it made', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(lock(), '');
    const made = 'e'.repeat(64);
    const sleep = vi.fn(() => {
      // The other init finishes: its files are in place and its lock is gone.
      for (const secret of bootstrapSecrets) writeFileSync(path(secret.name.toLowerCase()), made);
      rmSync(lock());
    });
    const result = run(env, true, sleep);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(0);
    expect(result.stdout.slice(0, -1)).toEqual(bootstrapSecrets.map(secret => `kept ${secret.file} ${env[secret.file]}`));
    expect(result.stdout.at(-1)).toBe(`Setup link: https://gym.example.org/setup#token=${made}`);
    // A variable that differs from what the other init made is refused, as for any existing file.
    expect(run({ ...env, AUTH_SECRET: 'f'.repeat(64) }).status).toBe(initRefusalStatus);
  });

  it('returns 1 rather than the refusal status on an unexpected failure, with its own message', () => {
    const io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
    const status = runInit({ root: true, chown: () => { throw new Error('Not a file error'); } }, io, { GYM_HOSTNAME: 'gym.example.org', ...fileEnv() });
    expect(status).toBe(1);
    expect(io.stderr).toHaveBeenCalledWith('Not a file error');
  });

  const isPartial = (path: string) => path.endsWith('.partial') && !isList(path);
  const steps: Record<string, (fail: () => never) => void> = {
    'the directory': fail => { links.beforeFile = (step, path) => { if (step === 'mkdir' && path === join(directory, 'secrets')) fail(); }; },
    'the lock': fail => { links.beforeFile = (step, path) => { if (step === 'open' && path === lock()) fail(); }; },
    'the lock\'s token': fail => { links.beforeFile = (step, path) => { if (step === 'write' && path === lock()) fail(); }; },
    'the link check': fail => { links.beforeLink = (_, target) => { if (target.endsWith('.link')) fail(); }; },
    'a new partial file': fail => { links.beforeFile = (step, path) => { if (step === 'open' && isPartial(path)) fail(); }; },
    'a partial file\'s value': fail => { links.beforeFile = (step, path) => { if (step === 'write' && isPartial(path)) fail(); }; },
    'a partial file\'s sync': fail => { links.beforeFile = (step, path) => { if (step === 'sync' && isPartial(path)) fail(); }; },
    'the list': fail => { links.beforeFile = (step, path) => { if (step === 'write' && isList(path)) fail(); }; },
    'the list\'s rename': fail => { links.beforeRename = from => { if (isList(from)) fail(); }; },
    'a link': fail => { links.beforeLink = (existing, target) => { if (isPartial(existing) && target === path('auth_secret')) fail(); }; },
    'a name struck out': fail => { links.beforeFile = step => { if (step === 'strike') fail(); }; },
    'the list\'s removal': fail => { links.beforeFile = (step, path) => { if (step === 'unlink' && path === pending()) fail(); }; },
  };
  it.each(Object.keys(steps).flatMap(step => [
    ...['ENOSPC', 'EDQUOT', 'EIO'].map(code => [step, code, 1] as const),
    ...['EACCES', 'EPERM', 'EROFS'].map(code => [step, code, initRefusalStatus] as const),
  ]))('decides by the error, not the step: %s failing with %s exits %i, and a rerun finishes', (step, code, status) => {
    const env = fileEnv();
    steps[step]!(() => { throw failWith(code); });
    const failed = run(env);
    expect(failed.status).toBe(status);
    expect(failed.stderr[0]).toContain(`(${code})`);
    expect(failed.stderr[0]).toMatch(status === 1 ? /Run the init again once that clears$/ : /Refusing to start$/);
    links.beforeFile = links.beforeLink = links.beforeRename = undefined;
    const left = fileNames.filter(name => existsSync(path(name))).map(name => [name, read(name)]);
    // No INIT_REGENERATE: the first start stopped, so its files are finished and those in place stay.
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual([...fileNames].sort());
    expect(left.map(([name]) => [name, read(name!)])).toEqual(left);
  });

  it.each([
    ...['ENOSPC', 'EDQUOT', 'EIO', 'ENOMEM', 'EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'EINTR', 'ESTALE', 'ETIMEDOUT'].map(code => [code, 1] as const),
    ...['EACCES', 'EPERM', 'EROFS'].map(code => [code, initRefusalStatus] as const),
  ])(
    'exits by the error when a new file\'s owner can\'t be set or an existing file can\'t be read: %s exits %i', (code, status) => {
      const env = fileEnv(), io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
      expect(runInit({ root: true, chown: () => { throw failWith(code); } }, io, { GYM_HOSTNAME: 'gym.example.org', ...env })).toBe(status);
      expect(readdirSync(join(directory, 'secrets'))).toEqual([]);
      expect(run(env).status).toBe(0);
      const before = snapshot();
      links.beforeRead = path => { if (path === env.AUTH_SECRET_FILE) throw failWith(code); };
      const unread = run(env);
      links.beforeRead = undefined;
      expect(unread.status).toBe(status);
      expect(unread.stderr[0]).toContain(env.AUTH_SECRET_FILE);
      expect(snapshot()).toEqual(before);
    });

  it('keeps a file that appeared while it made one, exiting 1 so that a rerun finishes', () => {
    const env = fileEnv();
    links.beforeLink = (_, target) => { if (target === env.AUTH_SECRET_FILE) writeFileSync(target, 'a'.repeat(64)); };
    const raced = run(env);
    links.beforeLink = undefined;
    expect(raced.status).toBe(1);
    expect(raced.stderr).toEqual([`The file AUTH_SECRET_FILE names appeared while the init made it: ${env.AUTH_SECRET_FILE}. Run the init again`]);
    expect(run(env).status).toBe(0);
    expect(read('auth_secret')).toBe('a'.repeat(64));
  });

  it('never makes a linked file anew once the init was killed before removing its list', () => {
    const env = fileEnv();
    killAt(env, (step, path) => step === 'unlink' && path === pending());
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual([...fileNames, '.gym-app-init.lock', '.gym-app-init.pending'].sort());
    const kept = read('app_password');
    rmSync(env.AUTH_SECRET_FILE!);
    const refused = run(env, true, waits);
    expect(refused.status).toBe(initRefusalStatus);
    expect(refused.stderr[0]).toMatch(/^The file AUTH_SECRET_FILE names is missing: /);
    expect(existsSync(env.AUTH_SECRET_FILE!)).toBe(false);
    expect(run({ ...env, INIT_REGENERATE: 'AUTH_SECRET' }, true, waits).status).toBe(0);
    expect(read('app_password')).toBe(kept);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual([...fileNames].sort());
  });

  it.each(fileNames.slice(0, -1).map((name, index) => [name, index] as const))(
    'finishes a first start killed once %s was linked, and refuses only that file when it went missing', (name, index) => {
      const env = fileEnv(), secret = bootstrapSecrets[index]!;
      // Its own partial file goes last, once its name is struck out of the list.
      killAt(env, (step, path) => step === 'unlink' && path.includes(`.${name}.`));
      expect(fileNames.filter(made => existsSync(path(made)))).toEqual(fileNames.slice(0, index + 1));
      const value = read(name);
      // Beside the earlier files, or an unrelated one for the first, whose directory would otherwise look new.
      if (index === 0) writeFileSync(path('setup_token'), 's'.repeat(64));
      rmSync(path(name));
      const refused = run(env, true, waits);
      expect(refused.status).toBe(initRefusalStatus);
      expect(refused.stderr[0]).toContain(`The file ${secret.file} names is missing: ${env[secret.file]}. The other secret files exist`);
      expect(refused.stderr[0]).toContain(`INIT_REGENERATE=${secret.name})`);
      writeFileSync(path(name), value);
      expect(run(env, true, waits).status).toBe(0);
      expect(read(name)).toBe(value);
      expect(readdirSync(join(directory, 'secrets')).sort()).toEqual([...fileNames].sort());
    });

  it('keeps a stopped start\'s list whole when the next init is killed while it writes its own', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(path('postgres_password'), 'a'.repeat(64));
    writeFileSync(pending(), `${fileNames.join('\n')}\n`);
    // Killed once its new list is open and still empty.
    killAt(env, (step, path) => step === 'write' && isList(path));
    expect(readFileSync(pending(), 'utf8')).toBe(`${fileNames.join('\n')}\n`);
    expect(readdirSync(join(directory, 'secrets')).filter(name => /^\.gym-app-init\.pending\..+\.partial$/.test(name))).toHaveLength(1);
    expect(run(env, true, waits).status).toBe(0);
    expect(read('postgres_password')).toBe('a'.repeat(64));
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual([...fileNames].sort());
  });

  it('stops, naming the takeover, when another init swept its unfinished list', () => {
    links.beforeRename = from => { if (isList(from)) rmSync(from); };
    const result = run(fileEnv());
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual([tookOver(join(directory, 'secrets'))]);
    expect(readdirSync(join(directory, 'secrets'))).toEqual([]);
  });

  it.each(['before it was read', 'before it was put back'])('waits for the lock again when another init swept its claim %s', when => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(lock(), 'stopped');
    let swept = false;
    const sweep = (claim: string) => {
      if (swept || !claim.endsWith('.stale')) return;
      swept = true;
      // Another init took the empty place and removed the claim as a stopped init's.
      writeFileSync(lock(), 'third');
      rmSync(claim);
    };
    if (when === 'before it was read') links.beforeRead = sweep;
    else {
      // What this one claims is a newer lock, which it would put back.
      links.beforeRename = from => { if (from === lock()) writeFileSync(lock(), 'other'); };
      links.beforeLink = sweep;
    }
    const held: string[] = [];
    const result = run(env, true, () => {
      if (!swept) return;
      held.push(readFileSync(lock(), 'utf8'));
      rmSync(lock());
    });
    expect(result.status).toBe(0);
    expect(held).toEqual(['third']);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual([...fileNames].sort());
  });

  it('knows its own lock from before it locked a further directory, and doesn\'t wait on it', () => {
    const env = fileEnv(), other = join(directory, 'z-other');
    env.SETUP_TOKEN_FILE = join(other, 'setup_token');
    expect(run(env).status).toBe(0);
    rmSync(env.APP_ENCRYPTION_KEY_FILE!);
    let token: string | undefined, putBack = false;
    links.beforeLink = (existing, target) => {
      if (token !== undefined || existing !== lock() || !target.endsWith('.link')) return;
      token = readFileSync(lock(), 'utf8');
      // With the first directory locked, a file in the other goes missing, so this init locks both and plans again.
      rmSync(env.SETUP_TOKEN_FILE!);
    };
    links.beforeFile = (step, path) => {
      // An init that had moved this one's first lock puts it back once this one let go of it.
      if (step !== 'open' || path !== lock() || token === undefined || putBack) return;
      putBack = true;
      writeFileSync(lock(), token);
    };
    // `run` fails on any wait.
    expect(run({ ...env, INIT_REGENERATE: 'APP_ENCRYPTION_KEY,SETUP_TOKEN' })).toMatchObject({ status: 0, stderr: [] });
    expect(putBack).toBe(true);
    expect(readdirSync(other)).toEqual(['setup_token']);
    expect(existsSync(lock())).toBe(false);
  });

  it.each([['an hour old', -60 * 60_000], ['dated ahead, as a network volume\'s clock may', 10 * 60_000], ['new', 0]])(
    'removes a stopped init\'s lock %s after a minute of its own waiting, by no clock but its own', (_, age) => {
      const env = fileEnv();
      mkdirSync(join(directory, 'secrets'));
      writeFileSync(lock(), 'stopped');
      const at = (Date.now() + age) / 1000;
      utimesSync(lock(), at, at);
      let waited = 0;
      const result = run(env, true, ms => { waited += ms; });
      expect(result.status).toBe(0);
      expect(waited).toBe(60_000);
      expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
    });

  it('starts its minute again whenever another init takes the lock', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(lock(), 'first');
    let waited = 0;
    const result = run(env, true, ms => {
      waited += ms;
      // Half a minute in, the holder finished and another init took the lock.
      if (waited === 30_000) writeFileSync(lock(), 'second');
    });
    expect(result.status).toBe(0);
    expect(waited).toBe(90_000);
  });

  it('lets one of two inits that judged one lock stale remove it, and the other leaves the first\'s new lock', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(lock(), 'stopped');
    let other: string | undefined;
    links.beforeRename = from => {
      if (from !== lock() || other !== undefined) return;
      // The other init removed the stopped lock first and took its own, just before this one renames what it judged stale.
      rmSync(lock());
      writeFileSync(lock(), other = 'other');
    };
    const held: string[] = [];
    const result = run(env, true, () => {
      if (other === undefined) return;
      // This init waits on the other's lock, put back where it was; then the other finishes.
      held.push(readFileSync(lock(), 'utf8'));
      rmSync(lock());
    });
    expect(result.status).toBe(0);
    expect(held).toEqual(['other']);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('never waits on its own lock through another spelling of the directory', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    // A junction on Windows, a symbolic link elsewhere: either way the same directory.
    symlinkSync(join(directory, 'secrets'), join(directory, 'alias'), 'junction');
    env.SETUP_TOKEN_FILE = join(directory, 'alias', 'setup_token');
    expect(run(env).status).toBe(0);
    expect(read('setup_token')).toMatch(/^[0-9a-f]{64}$/);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('holds no lock while it waits on another directory\'s', () => {
    const env = fileEnv();
    const other = join(directory, 'z-other');
    mkdirSync(other);
    env.SETUP_TOKEN_FILE = join(other, 'setup_token');
    writeFileSync(join(other, '.gym-app-init.lock'), 'busy');
    let sleeps = 0;
    const result = run(env, true, () => {
      sleeps += 1;
      // Its lock on the first directory would look stopped to an init waiting there all this time.
      expect(existsSync(lock())).toBe(false);
      if (sleeps === 3) rmSync(join(other, '.gym-app-init.lock'));
    });
    expect(result.status).toBe(0);
    expect(sleeps).toBe(3);
    expect(readdirSync(other)).toEqual(['setup_token']);
  });

  it('refuses to make a new value for a missing file while the others exist, naming it, until --regenerate names it', () => {
    const env = fileEnv();
    expect(run(env).status).toBe(0);
    rmSync(env.APP_ENCRYPTION_KEY_FILE!);
    rmSync(env.APP_PASSWORD_FILE!);
    const before = snapshot();
    const refused = run(env, true, () => { throw new Error('The init waited'); });
    expect(refused.status).toBe(initRefusalStatus);
    expect(refused.stdout).toEqual([]);
    expect(refused.stderr).toEqual([
      `The file APP_PASSWORD_FILE names is missing: ${env.APP_PASSWORD_FILE}. The file APP_ENCRYPTION_KEY_FILE names is missing: ${env.APP_ENCRYPTION_KEY_FILE}. ` +
      'The other secret files exist, so this install already uses the value it held, and a new one would not match it. Restore the file from where you ' +
      'keep a copy, or, to make a new value, run the init with --regenerate APP_PASSWORD --regenerate APP_ENCRYPTION_KEY ' +
      '(or INIT_REGENERATE=APP_PASSWORD,APP_ENCRYPTION_KEY). Refusing to start',
    ]);
    expect(snapshot()).toEqual(before);
    // One named is not enough while the other is still missing.
    expect(run({ ...env, INIT_REGENERATE: 'APP_ENCRYPTION_KEY' }).stderr[0]).toMatch(/^The file APP_PASSWORD_FILE names is missing: /);
    expect(snapshot()).toEqual(before);
    // A variable that seeds the file is the value the install uses, so it needs no flag.
    const seeded = run({ ...env, APP_PASSWORD: 'p'.repeat(64), INIT_REGENERATE: ' APP_ENCRYPTION_KEY, ' });
    expect(seeded.status).toBe(0);
    expect(seeded.stdout).toContain(`seeded APP_PASSWORD_FILE ${env.APP_PASSWORD_FILE} from APP_PASSWORD`);
    expect(seeded.stdout).toContain(`generated APP_ENCRYPTION_KEY_FILE ${env.APP_ENCRYPTION_KEY_FILE}`);
    expect(read('app_encryption_key')).toMatch(/^[0-9a-f]{64}$/);
    rmSync(env.AUTH_SECRET_FILE!);
    const io = { stdout: vi.fn(), stderr: vi.fn() };
    expect(runInit({ root: true, chown: vi.fn(), regenerate: ['AUTH_SECRET'] }, io, { ...env, GYM_HOSTNAME: 'gym.example.org' })).toBe(0);
    expect(io.stdout).toHaveBeenCalledWith(`generated AUTH_SECRET_FILE ${env.AUTH_SECRET_FILE}`);
    // The flag never replaces a file that exists.
    const kept = snapshot();
    expect(run({ ...env, INIT_REGENERATE: 'AUTH_SECRET' }).status).toBe(0);
    expect(snapshot()).toEqual(kept);
  });

  describe('with the origin check\'s value in a volume of its own, as the one-file Compose install has it', () => {
    const marker = () => join(directory, 'origin', 'nonce');
    const nasEnv = (): NodeJS.ProcessEnv => ({ ...fileEnv(), HTTPS_ROUTE: 'certificate', PLAINGYM_ORIGIN_NONCE_FILE: marker() });
    const loseSecrets = () => {
      rmSync(join(directory, 'secrets'), { recursive: true });
      mkdirSync(join(directory, 'secrets'));
    };
    const allNames = bootstrapSecrets.map(secret => secret.name);

    it('makes every file on a first start and leaves a marker that holds none of their values', () => {
      const first = run(nasEnv());
      expect(first.status).toBe(0);
      expect(first.stdout.slice(0, fileNames.length)).toEqual(bootstrapSecrets.map(secret => `generated ${secret.file} ${path(secret.name.toLowerCase())}`));
      expect(readdirSync(join(directory, 'origin'))).toEqual(['nonce']);
      const held = readFileSync(marker(), 'utf8');
      for (const name of fileNames) expect(read(name).includes(held) || held.includes(read(name))).toBe(false);
    });

    it('finishes a first start stopped among its links, or before its marker, without INIT_REGENERATE', () => {
      const env = nasEnv();
      let linked = 0;
      links.beforeLink = (_existing, target) => {
        if (fileNames.some(name => target === path(name)) && (linked += 1) > 2) throw failWith('ENOSPC');
      };
      expect(run(env).status).toBe(1);
      links.beforeLink = undefined;
      expect(existsSync(marker())).toBe(false);
      expect(run(env).status).toBe(0);
      const made = snapshot();
      // Stopped once every secret file was in place, before the marker.
      rmSync(marker());
      expect(run(env).status).toBe(0);
      expect(snapshot()).toEqual(made);
      expect(existsSync(marker())).toBe(true);
    });

    it('starts as a first start does when it stopped before its first link', () => {
      const env = nasEnv();
      links.beforeLink = (_existing, target) => { if (target === path(fileNames[0]!)) throw failWith('ENOSPC'); };
      expect(run(env).status).toBe(1);
      links.beforeLink = undefined;
      expect(run(env).status).toBe(0);
    });

    it('refuses to make new secrets when every file is gone beside the marker, naming the backup to restore', () => {
      const env = nasEnv();
      expect(run(env).status).toBe(0);
      loseSecrets();
      const refused = run(env);
      expect(refused.status).toBe(initRefusalStatus);
      expect(refused.stdout).toEqual([]);
      expect(refused.stderr).toHaveLength(1);
      expect(refused.stderr[0]).toContain(`The file APP_ENCRYPTION_KEY_FILE names is missing: ${env.APP_ENCRYPTION_KEY_FILE}. `);
      expect(refused.stderr[0]).toContain(`Every secret file is gone, though an earlier start made them (${marker()} is still there)`);
      expect(refused.stderr[0]).toContain('restore the gym from a backup, with its backup private key, on a new install (docs/install-nas.md, "Backups")');
      expect(refused.stderr[0]).toMatch(new RegExp(`INIT_REGENERATE=${allNames.join(',')}\\)\\. Refusing to start$`));
      expect(readdirSync(join(directory, 'secrets'))).toEqual([]);
      // The directory gone too, as with a volume made anew.
      rmSync(join(directory, 'secrets'), { recursive: true });
      expect(run(env).status).toBe(initRefusalStatus);
    });

    it('makes them anew once INIT_REGENERATE names every one, or a variable seeds it', () => {
      const env = nasEnv();
      expect(run(env).status).toBe(0);
      const lost = read('app_encryption_key');
      loseSecrets();
      const some = run({ ...env, INIT_REGENERATE: 'APP_PASSWORD' });
      expect(some.status).toBe(initRefusalStatus);
      expect(some.stderr[0]).not.toContain('APP_PASSWORD_FILE');
      expect(readdirSync(join(directory, 'secrets'))).toEqual([]);
      const others = allNames.filter(name => name !== 'APP_PASSWORD');
      const made = run({ ...env, APP_PASSWORD: 'p'.repeat(64), INIT_REGENERATE: others.join(',') });
      expect(made.status).toBe(0);
      expect(made.stdout).toContain(`seeded APP_PASSWORD_FILE ${env.APP_PASSWORD_FILE} from APP_PASSWORD`);
      expect(read('app_encryption_key')).not.toBe(lost);
      expect(run(env).status).toBe(0);
    });

    it('keeps an install from before the marker and leaves one, so a volume lost later is refused', () => {
      expect(run(fileEnv()).status).toBe(0);
      const made = snapshot();
      expect(existsSync(marker())).toBe(false);
      expect(run(nasEnv()).status).toBe(0);
      expect(snapshot()).toEqual(made);
      loseSecrets();
      expect(run(nasEnv()).status).toBe(initRefusalStatus);
    });

    it('counts a damaged marker, and starts anew when the marker\'s volume is gone as well', () => {
      const env = nasEnv();
      expect(run(env).status).toBe(0);
      writeFileSync(marker(), '');
      loseSecrets();
      expect(run(env).status).toBe(initRefusalStatus);
      rmSync(join(directory, 'origin'), { recursive: true });
      expect(run(env).status).toBe(0);
    });
  });

  it('refuses a name --regenerate doesn\'t know, writing nothing', () => {
    const result = run({ ...fileEnv(), INIT_REGENERATE: 'APP_ENCRYPTION_KEY,APP_KEY' });
    expect(result.status).toBe(initRefusalStatus);
    expect(result.stderr).toEqual([
      `--regenerate and INIT_REGENERATE take the names of bootstrap secrets (${bootstrapSecrets.map(secret => secret.name).join(', ')}), not "APP_KEY". Refusing to start`,
    ]);
    expect(existsSync(join(directory, 'secrets'))).toBe(false);
  });

  it('stops without linking a file when a later init took its lock over, and leaves that init\'s lock', () => {
    const env = fileEnv();
    let replaced = false;
    const chown = vi.fn(() => {
      if (replaced) return;
      // A later init judged this slow one stopped, removed its lock and took its own.
      rmSync(lock());
      writeFileSync(lock(), 'later');
      replaced = true;
    });
    expect(() => initSecretFiles(env, { root: true, chown, sleep: () => { throw new Error('The init waited'); } })).toThrow(tookOver(join(directory, 'secrets')));
    expect(readFileSync(lock(), 'utf8')).toBe('later');
    // No secret file and no partial file of its own.
    expect(readdirSync(join(directory, 'secrets'))).toEqual(['.gym-app-init.lock']);
  });

  it('stops and leaves no list when a later init took its lock over and has finished', () => {
    const env = fileEnv();
    let finished = false;
    const chown = vi.fn(() => {
      if (finished) return;
      // A later init judged this slow one stopped, took its lock over, made the files and let go of the lock.
      rmSync(lock());
      finished = true;
    });
    expect(() => initSecretFiles(env, { root: true, chown, sleep: () => { throw new Error('The init waited'); } })).toThrow(tookOver(join(directory, 'secrets')));
    // No secret file, no partial file and no list that would let a later init make a file the install already uses.
    expect(readdirSync(join(directory, 'secrets'))).toEqual([]);
  });

  it('stops rather than share the place when a third init took it while it put back another\'s new lock', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(lock(), 'stopped');
    let other: string | undefined;
    links.beforeRename = from => {
      if (from !== lock() || other !== undefined) return;
      // The other init removed the stopped lock and took its own, just before this one renames what it judged stale.
      rmSync(lock());
      writeFileSync(lock(), other = 'other');
    };
    links.beforeLink = (existing, target) => {
      // A third init took the empty place before the put-back.
      if (existing.endsWith('.stale') && target === lock()) writeFileSync(lock(), 'third');
    };
    let waited = 0;
    const result = run(env, true, ms => { waited += ms; });
    expect(waited).toBe(60_000);
    expect(result.status).toBe(1);
    expect(result.stderr[0]).toMatch(/^The init moved another init's new lock .* \(EEXIST\): a third init has taken the place\. This init stops/);
    expect(readdirSync(join(directory, 'secrets'))).toEqual(['.gym-app-init.lock']);
    expect(readFileSync(lock(), 'utf8')).toBe('third');
  });

  it('reads a stale lock again before removing it, and leaves one another init took meanwhile', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    writeFileSync(lock(), 'stopped');
    let waited = 0, reads = 0, renamed = false;
    links.beforeRename = from => { if (from === lock()) renamed = true; };
    links.beforeRead = path => {
      // Between this init's last look at the stopped lock and its removal, another removes it and takes its own.
      if (path === lock() && waited >= 60_000 && ++reads === 2) writeFileSync(lock(), 'other');
    };
    const result = run(env, true, ms => {
      waited += ms;
      // Then the other finishes.
      if (waited === 60_100) rmSync(lock());
    });
    expect(result.status).toBe(0);
    expect(renamed).toBe(false);
  });

  it('tries again, rather than report a mount without links, when its lock was moved away during the link check', () => {
    const env = fileEnv();
    const moved = join(directory, 'moved');
    let reads = 0;
    links.beforeLink = (existing, target) => {
      // Another init judging the lock stale moves it away for a moment, just as this one checks links with it.
      if (existing !== lock() || !target.endsWith('.link') || existsSync(moved)) return;
      linkSync(lock(), moved);
      rmSync(lock());
    };
    links.beforeRead = path => {
      // The other init puts this one's lock back only after this one let go of it and looks at the lock again.
      if (path === lock() && existsSync(moved) && ++reads === 2) linkSync(moved, lock());
    };
    const result = run(env);
    expect(result.status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('locks the directory of a file removed between its two plans before making it', () => {
    const env = fileEnv();
    const other = join(directory, 'z-other');
    env.SETUP_TOKEN_FILE = join(other, 'setup_token');
    expect(run(env).status).toBe(0);
    rmSync(env.APP_ENCRYPTION_KEY_FILE!);
    links.beforeLink = (existing, target) => {
      // Once this init holds the first directory's lock, the setup token in the other directory is removed.
      if (existing === lock() && target.endsWith('.link') && existsSync(env.SETUP_TOKEN_FILE!)) rmSync(env.SETUP_TOKEN_FILE!);
      if (target === env.SETUP_TOKEN_FILE) expect(existsSync(join(other, '.gym-app-init.lock'))).toBe(true);
    };
    const result = run({ ...env, INIT_REGENERATE: 'APP_ENCRYPTION_KEY,SETUP_TOKEN' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`generated SETUP_TOKEN_FILE ${env.SETUP_TOKEN_FILE}`);
    expect(readdirSync(other)).toEqual(['setup_token']);
  });

  it('removes what stopped inits left of their claims of a stale lock and their link checks', () => {
    const env = fileEnv();
    mkdirSync(join(directory, 'secrets'));
    for (const name of ['.gym-app-init.lock.0123456789ab.stale', '.gym-app-init.lock.ba9876543210.link']) writeFileSync(join(directory, 'secrets', name), 'left');
    expect(run(env).status).toBe(0);
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
  });

  it('ends two inits started at once with one complete set of files, which both print', async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, ...fileEnv(), GYM_HOSTNAME: 'gym.example.org', INIT_MODULE: new URL('./init.ts', import.meta.url).href, START_AT: String(Date.now() + 5_000),
    };
    // Each child loads the init, waits for the shared start time, then runs it as the image's root init does.
    const child = [
      'const { runInit } = await import(process.env.INIT_MODULE);',
      'while (Date.now() < Number(process.env.START_AT));',
      'const lines = [];',
      'const status = runInit({ root: true, chown() {} }, { stdout: line => lines.push(line), stderr: line => lines.push(`stderr ${line}`) });',
      'process.stdout.write(JSON.stringify({ status, lines }));',
    ].join('\n');
    const runs = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), windowsHide: true, timeout: 30_000, env,
    })));
    const results = runs.map(({ stdout }) => JSON.parse(stdout) as { status: number; lines: string[] });
    for (const result of results) expect(result).toMatchObject({ status: 0 });
    expect(readdirSync(join(directory, 'secrets')).sort()).toEqual(bootstrapSecrets.map(secret => secret.name.toLowerCase()).sort());
    for (const secret of bootstrapSecrets) {
      expect(read(secret.name.toLowerCase())).toMatch(/^[0-9a-f]{64}$/);
      expect(results.filter(result => result.lines.includes(`generated ${secret.file} ${env[secret.file]}`))).toHaveLength(1);
    }
    for (const result of results) expect(result.lines.at(-1)).toBe(`Setup link: https://gym.example.org/setup#token=${read('setup_token')}`);
  }, 60_000);
});
