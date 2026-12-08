// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { inBackground } from '../core/background.js';
import { clock as defaultClock } from '../core/clock.js';
import { tenancyMode, type TenancyMode } from '../core/tenancy.js';
import { createGymStatusService, type GymStatusAction } from '../areas/operator/status.js';
import type { GymsSubcommand } from './gyms.js';

/**
 * `gyms suspend <gym-id>` and `gyms resume <gym-id>`, the operator API's status actions: the same service, so the same
 * result. Each prints `{"gymId","status"}`; a single-gym install refuses both.
 */
export function createStatusSubcommands(options: { mode?: TenancyMode; scope?: typeof forGym; clock?: Clock } = {}): readonly GymsSubcommand[] {
  const subcommand = (action: GymStatusAction): GymsSubcommand => {
    const usage = `gyms ${action} <gym-id>`;
    return { name: action, usage: [usage], async run(args, io) {
      if (args.length !== 1) { io.stderr('Usage: ' + usage); return 2; }
      try {
        if ((options.mode ?? tenancyMode()) !== 'multi') throw new AppError('forbidden', `Gym ${action} requires TENANCY=multi`);
        const gymId = idSchema.safeParse(args[0]);
        if (!gymId.success) throw new AppError('invalid_request', 'Invalid gym ID');
        const change = createGymStatusService({ scope: options.scope ?? forGym, clock: options.clock ?? defaultClock });
        // A command waits for a resume's whole catch-up, which would stop with the process.
        io.stdout(JSON.stringify(await inBackground(() => change(gymId.data, action)))); return 0;
      } catch (error) { io.stderr(error instanceof AppError ? error.message : `Unable to ${action} the gym`); return 1; }
    } };
  };
  return [subcommand('suspend'), subcommand('resume')];
}

/** The `gyms` subcommands that change a gym's status, matching the operator API's status actions. */
export const subcommands: readonly GymsSubcommand[] = createStatusSubcommands();
