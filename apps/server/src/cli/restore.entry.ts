// SPDX-License-Identifier: AGPL-3.0-only
// This maintenance entry is bundled separately and never starts an HTTP listener or job worker.
// eslint-disable-next-line no-restricted-imports
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { maintenanceCommand, reportRestoreResume, snapshotCheckTimeoutMs } from './restore.js';
import { readSecretFiles, SecretFileError } from '../core/secret-files.js';
import { runInit, runSetupLink } from './init.js';

const args = process.argv.slice(2);
if (args[0] === 'init') {
  // `gym-app init` creates the secret files, so it runs before they exist and reads none of them first; with
  // `--setup-link` it waits for the gym's address to reach the install, then prints the setup link. Each
  // `--regenerate <NAME>` lets it make a new value for that secret's missing file though the other files exist.
  const io = { stdout: (line: string) => process.stdout.write(line + '\n'), stderr: (line: string) => process.stderr.write(line + '\n') };
  const options = args.slice(1), regenerate = options.filter((_, index) => index % 2 === 1);
  if (args.length === 2 && args[1] === '--setup-link') process.exitCode = await runSetupLink(io);
  else if (options.length % 2 === 0 && options.every((option, index) => index % 2 === 1 || option === '--regenerate'))
    process.exitCode = runInit({ root: process.getuid?.() === 0, ...(regenerate.length ? { regenerate } : {}) }, io);
  else {
    io.stderr('Usage: gym-app init [--regenerate <NAME>]... | gym-app init --setup-link');
    process.exitCode = 2;
  }
} else {
  await maintenance();
}

async function maintenance(): Promise<void> {
  // `docker compose run --entrypoint node` and `docker compose exec` skip the image's entrypoint, so the secrets
  // given as files are read here, by the same rule.
  try { readSecretFiles(); } catch (error) {
    if (!(error instanceof SecretFileError)) throw error;
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
    return;
  }
  // This read-only command must exit even if opening or closing the database never settles.
  const checkDeadline = args[0] === 'snapshot-check' ? setTimeout(() => {
    process.stderr.write('Snapshot availability check timed out\n');
    process.exit(1);
  }, snapshotCheckTimeoutMs) : undefined;
  try {
    if (args[0] === 'snapshot' || args[0] === 'snapshot-check') {
      if (!process.env.DATABASE_URL) throw new Error('Missing application database URL');
      // Snapshot bookkeeping needs one connection per pool (connectionBudget.maintenanceCli).
      await initializeDatabase(process.env.DATABASE_URL, 1, 1);
    }
    await maintenanceCommand(args);
  } catch (error) {
    const { reportMaintenanceFailure } = await import('./restore.failure.js');
    const { KeyRotationRefusedError } = await import('./restore.rotate-key.js');
    reportMaintenanceFailure(args, error);
    if (args[0] === 'restore' || args[0] === 'restore-files' || args[0] === 'resume') await reportRestoreResume();
    process.exitCode = error instanceof KeyRotationRefusedError ? error.exitCode : 1;
  } finally { try { await closeDatabase(); } finally { clearTimeout(checkDeadline); } }
}
