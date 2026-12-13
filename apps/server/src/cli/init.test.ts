// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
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
 * check passed; and what happens just before a rename (`beforeRename`), as another init would do it.
 */
const links = vi.hoisted(() => ({
  failure: undefined as string | undefined, afterCheck: false, beforeRename: undefined as ((from: string) => void) | undefined,
  beforeLink: undefined as ((existing: string, target: string) => void) | undefined,
  beforeRead: undefined as ((path: string) => void) | undefined,
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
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
    expect(result.status).toBe(initRefusalStatus);
    expect(result.stderr).toEqual([
      `The init can't put the file ${bootstrapSecrets[0].file} names in place: ${env[bootstrapSecrets[0].file]} (ENOSPC). Refusing to start`,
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
    expect(failed.status).toBe(initRefusalStatus);
    expect(failed.stderr).toEqual([`The init can't put the file ${bootstrapSecrets[2].file} names in place: ${third} (EIO). Refusing to start`]);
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

  it('returns 1 rather than the refusal status on an unexpected failure', () => {
    const io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
    const status = runInit({ root: true, chown: () => { throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); } }, io,
      { GYM_HOSTNAME: 'gym.example.org', ...fileEnv() });
    expect(status).toBe(1);
    expect(io.stderr).toHaveBeenCalledWith('EIO: i/o error');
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
    links.beforeRename = () => { renamed = true; };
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
