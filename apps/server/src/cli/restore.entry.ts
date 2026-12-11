// SPDX-License-Identifier: AGPL-3.0-only
// This maintenance entry is bundled separately and never starts an HTTP listener or job worker.
// eslint-disable-next-line no-restricted-imports
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { maintenanceCommand, reportRestoreResume, snapshotCheckTimeoutMs } from './restore.js';
import { readSecretFiles, SecretFileError } from '../core/secret-files.js';
import { runInit } from './init.js';

const args = process.argv.slice(2);
if (args[0] === 'init') {
  // `gym-app init` creates the secret files, so it runs before they exist and reads none of them first.
  process.exitCode = runInit({ root: process.getuid?.() === 0 }, {
    stdout: line => process.stdout.write(line + '\n'), stderr: line => process.stderr.write(line + '\n'),
  });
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
