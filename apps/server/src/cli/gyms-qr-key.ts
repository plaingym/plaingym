// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { parseEncryptionKey } from '../core/secrets.js';
import { tenancyMode, type TenancyMode } from '../core/tenancy.js';
import { createGymKeyReplacer, type GymKeyReplacement } from '../areas/settings/gym-keys.js';
import type { GymsSubcommand } from './gyms.js';

const usage = 'gyms qr-key <gym-id> --confirm';
const consequence = "Every member's QR check-in code changes and every household PIN is cleared";
type ReplaceKey = (gymId: string) => Promise<GymKeyReplacement>;

/**
 * `gyms qr-key <gym-id> --confirm`: gives one gym a new QR check-in key, generated and stored as gym creation does,
 * also when its key was removed. Without `--confirm` it changes nothing and says what would change. It prints
 * `{"gymId","checkinCodes","pinsCleared"}`, never the key; running app processes use the new key at once.
 */
export function createQrKeySubcommand(options: { mode?: TenancyMode; replace?: ReplaceKey } = {}): GymsSubcommand {
  return { name: 'qr-key', usage: [usage], async run(args, io) {
    if (args.length !== 2 && args.length !== 1) { io.stderr('Usage: ' + usage); return 2; }
    if (args[1] !== undefined && args[1] !== '--confirm') { io.stderr('Usage: ' + usage); return 2; }
    let mode: TenancyMode;
    // Nothing has started: name the setting rather than suggest a retry.
    try { mode = options.mode ?? tenancyMode(); } catch (error) {
      io.stderr(`Check the install's settings: ${error instanceof Error ? error.message : 'unreadable'}`); return 1;
    }
    try {
      if (mode !== 'multi') throw new AppError('forbidden', 'Replacing a gym key requires TENANCY=multi');
      if (!idSchema.safeParse(args[0]).success) throw new AppError('invalid_request', 'Invalid gym ID');
      if (args[1] !== '--confirm') {
        io.stderr(`${consequence}. Nothing changed; run the same command with --confirm to replace the key.`); return 2;
      }
      let replace = options.replace;
      // Nothing has started: name the setting rather than suggest a retry. These messages name settings, never values.
      if (!replace) try { replace = createGymKeyReplacer({ key: parseEncryptionKey(process.env.APP_ENCRYPTION_KEY ?? '') }); } catch (error) {
        io.stderr(`Check the install's settings: ${error instanceof Error ? error.message : 'unreadable'}`); return 1;
      }
      const result = await replace(args[0]!);
      io.stdout(JSON.stringify(result));
      io.stderr(`${consequence}: members see their new code in the portal, and staff set each household's PIN again.`);
      return 0;
    } catch (error) { io.stderr(error instanceof AppError ? error.message : 'Unable to replace the gym key'); return 1; }
  } };
}

/** The `gyms` subcommand that gives a gym a new QR check-in key. */
export const subcommands: readonly GymsSubcommand[] = [createQrKeySubcommand()];
