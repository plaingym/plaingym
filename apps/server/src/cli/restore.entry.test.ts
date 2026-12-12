// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KeyRotationPartialError, KeyRotationRefusedError, KeyRotationUnstartedError } from './restore.rotate-key.js';

const mocks = vi.hoisted(() => ({ command: vi.fn(), initialize: vi.fn(), close: vi.fn(), report: vi.fn(), resume: vi.fn(), init: vi.fn(), setupLink: vi.fn() }));
vi.mock('@plaingym/db/client', () => ({ initializeDatabase: mocks.initialize, closeDatabase: mocks.close }));
vi.mock('./init.js', () => ({ runInit: mocks.init, runSetupLink: mocks.setupLink }));
vi.mock('./restore.js', () => ({ maintenanceCommand: mocks.command, reportRestoreResume: mocks.resume, snapshotCheckTimeoutMs: 30_000 }));
vi.mock('./restore.failure.js', () => ({ reportMaintenanceFailure: mocks.report }));
vi.mock('./restore.rotate-key.js', () => {
  class KeyRotationRefusedError extends Error { readonly exitCode: number = 3; }
  return { KeyRotationRefusedError, KeyRotationPartialError: class extends KeyRotationRefusedError { override readonly exitCode = 2; },
    KeyRotationUnstartedError: class extends KeyRotationRefusedError { override readonly exitCode = 4; } };
});
const savedExitCode = process.exitCode;
const savedArgs = process.argv;
afterEach(() => { process.exitCode = savedExitCode; process.argv = savedArgs; vi.clearAllMocks(); });

it.each([
  [new Error('Unexpected failure'), 1],
  [new KeyRotationPartialError('Rerun with the same keys'), 2],
  [new KeyRotationRefusedError('Preflight refused'), 3],
  [new KeyRotationUnstartedError('No value uses the new key'), 4],
] as const)('maps the maintenance failure exit status and still closes the database (%s)', async (error, status) => {
  vi.resetModules();
  process.argv = ['node', 'maintenance.mjs', 'rotate-key'];
  mocks.command.mockRejectedValueOnce(error);
  await import('./restore.entry.js');
  expect(process.exitCode).toBe(status);
  expect(mocks.report).toHaveBeenCalledWith(expect.any(Array), error);
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.resume).not.toHaveBeenCalled();
});

it.each(['initialize', 'close'] as const)('bounds snapshot-check while database %s never settles', async phase => {
  vi.resetModules(); vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL', 'postgres://app:unused@127.0.0.1:1/unused');
  let finish!: () => void;
  mocks[phase].mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  process.argv = ['node', 'maintenance.mjs', 'snapshot-check', '00000000-0000-4000-8000-000000000001'];
  try {
    const entry = import('./restore.entry.js');
    await vi.waitFor(() => expect(mocks[phase]).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(stderr).toHaveBeenCalledWith('Snapshot availability check timed out\n');
    finish(); await entry;
    expect(vi.getTimerCount()).toBe(0);
  } finally { exit.mockRestore(); stderr.mockRestore(); vi.useRealTimers(); vi.unstubAllEnvs(); }
});

/** Secrets and URLs the entry may set, cleared and restored around each test. */
const stubSecrets = (env: Record<string, string>) => {
  for (const name of ['MAINTENANCE_PASSWORD', 'MAINTENANCE_PASSWORD_FILE', 'MAINTENANCE_DATABASE_URL', 'APP_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEY_FILE',
    'SETUP_TOKEN_FILE', 'PGHOST', 'PGPORT', 'POSTGRES_DB']) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
};

it('reads the secret files before a command that skipped the entrypoint, building the maintenance URL', async () => {
  vi.resetModules();
  const directory = mkdtempSync(join(tmpdir(), 'plaingym-entry-'));
  try {
    writeFileSync(join(directory, 'maintenance-password'), 'file-password\n');
    stubSecrets({ MAINTENANCE_PASSWORD_FILE: join(directory, 'maintenance-password') });
    process.argv = ['node', 'maintenance.mjs', 'restore-connect'];
    let seen: string | undefined;
    mocks.command.mockImplementationOnce(async () => { seen = process.env.MAINTENANCE_DATABASE_URL; });
    await import('./restore.entry.js');
    expect(seen).toBe('postgres://maintenance:file-password@postgres:5432/plaingym');
    expect(process.exitCode).toBe(savedExitCode);
  } finally { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); }
});

it('refuses a secret that differs from its file, naming it but neither value, and runs nothing', async () => {
  vi.resetModules();
  const directory = mkdtempSync(join(tmpdir(), 'plaingym-entry-'));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    writeFileSync(join(directory, 'key'), 'a'.repeat(64));
    stubSecrets({ APP_ENCRYPTION_KEY: 'b'.repeat(64), APP_ENCRYPTION_KEY_FILE: join(directory, 'key') });
    process.argv = ['node', 'maintenance.mjs', 'rotate-key'];
    await import('./restore.entry.js');
    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      'APP_ENCRYPTION_KEY is set and differs from the file APP_ENCRYPTION_KEY_FILE names; remove one of the two. Refusing to start\n');
    expect(mocks.command).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
  } finally { stderr.mockRestore(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); }
});

it('runs the init before the secret files exist, as root only when the process is', async () => {
  vi.resetModules();
  stubSecrets({ SETUP_TOKEN_FILE: join(tmpdir(), 'plaingym-entry-missing', 'setup-token') });
  try {
    process.argv = ['node', 'maintenance.mjs', 'init'];
    mocks.init.mockReturnValueOnce(1);
    await import('./restore.entry.js');
    expect(process.exitCode).toBe(1);
    expect(mocks.init).toHaveBeenCalledExactlyOnceWith({ root: process.getuid?.() === 0 }, expect.anything());
    expect(mocks.command).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it('passes each --regenerate name to the init', async () => {
  vi.resetModules();
  process.argv = ['node', 'maintenance.mjs', 'init', '--regenerate', 'AUTH_SECRET', '--regenerate', 'SETUP_TOKEN'];
  mocks.init.mockReturnValueOnce(0);
  await import('./restore.entry.js');
  expect(process.exitCode).toBe(0);
  expect(mocks.init).toHaveBeenCalledExactlyOnceWith({ root: process.getuid?.() === 0, regenerate: ['AUTH_SECRET', 'SETUP_TOKEN'] }, expect.anything());
});

it('waits for the setup link with --setup-link, reading no secret file first', async () => {
  vi.resetModules();
  stubSecrets({ SETUP_TOKEN_FILE: join(tmpdir(), 'plaingym-entry-missing', 'setup-token') });
  try {
    process.argv = ['node', 'maintenance.mjs', 'init', '--setup-link'];
    mocks.setupLink.mockResolvedValueOnce(0);
    await import('./restore.entry.js');
    expect(process.exitCode).toBe(0);
    expect(mocks.setupLink).toHaveBeenCalledOnce();
    expect(mocks.init).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it.each([[['--link']], [['--regenerate']], [['--regenerate', 'AUTH_SECRET', '--setup-link']]])('refuses any other init arguments: %j', async extra => {
  vi.resetModules();
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    process.argv = ['node', 'maintenance.mjs', 'init', ...extra];
    await import('./restore.entry.js');
    expect(process.exitCode).toBe(2);
    expect(stderr).toHaveBeenCalledWith('Usage: gym-app init [--regenerate <NAME>]... | gym-app init --setup-link\n');
    expect(mocks.init).not.toHaveBeenCalled();
    expect(mocks.setupLink).not.toHaveBeenCalled();
  } finally { stderr.mockRestore(); }
});
