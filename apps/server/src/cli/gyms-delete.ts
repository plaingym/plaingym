// SPDX-License-Identifier: AGPL-3.0-only
import { forSystem, RevisionConflictError } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../core/clock.js';
import { parseEncryptionKey } from '../core/secrets.js';
import { tenancyMode, type TenancyMode } from '../core/tenancy.js';
import { createRuntimeUploads } from '../infra/storage/runtime.js';
import { createGymDeleteService } from '../areas/settings/gym-delete.js';
import { createOperatorGymDelete } from '../areas/operator/delete.js';
import type { GymsSubcommand } from './gyms.js';

const usage = 'gyms delete <gym-id> <slug>';
type RemoveGym = (gymId: string, slug: string) => Promise<void>;

/** The install's own deletion: its uploads (`UPLOADS_S3_*` or `UPLOADS_DIR`) and database, as the app uses them. */
async function removeWithInstall(gymId: string, slug: string): Promise<void> {
  let uploads: ReturnType<typeof createRuntimeUploads>;
  try {
    // Uploads never build a download link here, so the origin is never read.
    uploads = createRuntimeUploads(process.env, parseEncryptionKey(process.env.APP_ENCRYPTION_KEY ?? ''), async () => 'https://maintenance.invalid');
  } catch (error) {
    // Nothing has started: name the setting to fix rather than suggest a retry. These messages name settings, never values.
    throw new AppError('invalid_request', `Check the install's settings: ${error instanceof Error ? error.message : 'unreadable'}`);
  }
  try {
    const gymDelete = createGymDeleteService({ clock: defaultClock, removeUploads: uploads.removeGym });
    await createOperatorGymDelete({ system: forSystem, gymDelete })(gymId, slug);
  } finally { uploads.close(); }
}

/**
 * `gyms delete <gym-id> <slug>`: the operator API's delete, from the command line. The slug repeats the gym's as
 * confirmation. A deletion that fails partway leaves the gym `deleting`; the same command finishes it.
 */
export function createDeleteSubcommand(options: { mode?: TenancyMode; remove?: RemoveGym } = {}): GymsSubcommand {
  return { name: 'delete', usage: [usage], async run(args, io) {
    if (args.length !== 2) { io.stderr('Usage: ' + usage); return 2; }
    let mode: TenancyMode;
    // Nothing has started: name the setting rather than suggest a retry.
    try { mode = options.mode ?? tenancyMode(); } catch (error) {
      io.stderr(`Check the install's settings: ${error instanceof Error ? error.message : 'unreadable'}`); return 1;
    }
    try {
      if (mode !== 'multi') throw new AppError('forbidden', 'Gym deletion requires TENANCY=multi');
      if (!idSchema.safeParse(args[0]).success) throw new AppError('invalid_request', 'Invalid gym ID');
      await (options.remove ?? removeWithInstall)(args[0]!, args[1]!);
      io.stdout(JSON.stringify({ deleted: true })); return 0;
    } catch (error) {
      io.stderr(error instanceof AppError ? error.message
        : error instanceof RevisionConflictError ? 'The gym changed while the command ran; run the same command again to finish its deletion'
          : 'Unable to delete the gym. If its deletion started, it stays deleting: run the same command again to finish it');
      return 1;
    }
  } };
}

/** The `gyms` subcommand that deletes a gym, matching the operator API's delete action. */
export const subcommands: readonly GymsSubcommand[] = [createDeleteSubcommand()];
