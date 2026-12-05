// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gyms } from '@plaingym/db';
import type { Command } from '../cli/index.js';
import { runSeeds } from './seed/index.js';
import { defaultFlavourId, demoFlavours, findFlavour, UnknownFlavourError } from './seed/flavours/index.js';
import { sandboxFlavourId, sandboxSettings } from './config.js';

const usage = `Usage: seed <gym-uuid> [--flavour <id>] (default ${defaultFlavourId})`;
/**
 * Apply the same sample content used by demo sandbox creation, as the flavour of gym it names. Without one, a demo
 * sandbox gets its own flavour again and any other gym the default. A sandbox takes no flavour but its own: its
 * replacement and its screen links follow the one it stores.
 */
export function createSeedCommand(scope: typeof forGym = forGym, seed = runSeeds): Command {
  return { id: 'seed', description: 'Apply sample content to a gym', async run(args, io) {
    const option = args.indexOf('--flavour'), id = option < 0 ? undefined : args[option + 1];
    const rest = option < 0 ? args : args.filter((_, index) => index !== option && index !== option + 1);
    if (rest.length !== 1 || (option >= 0 && id === undefined) || rest[0]!.startsWith('--')) { io.stderr(usage); return 2; }
    if (id !== undefined && !demoFlavours.has(id)) {
      io.stderr(`Unknown flavour "${id}". Flavours: ${[...demoFlavours.keys()].sort().join(', ')}`); return 2;
    }
    try {
      const gymId = rest[0]!;
      const [gym] = await scope(gymId, (tx) => tx.select({ timezone: gyms.timezone, settings: gyms.settings }).from(gyms).where(eq(gyms.id, gymId)));
      if (!gym) throw new Error('Gym not found');
      const demo = sandboxSettings(gym.settings);
      if (demo && id !== undefined && id !== sandboxFlavourId(demo)) {
        io.stderr(`Unable to seed gym: this demo sandbox's flavour is "${sandboxFlavourId(demo)}", so --flavour "${id}" is refused`); return 2;
      }
      const flavour = findFlavour(id ?? demo?.flavour);
      await seed({ gymId, timezone: gym.timezone, enabledModules: new Set(), flavour });
      io.stdout('Seed complete'); return 0;
    } catch (error) {
      // A sandbox whose stored flavour is gone: say so, with the list of the ones there are.
      io.stderr(error instanceof UnknownFlavourError ? `Unable to seed gym: ${error.message}` : 'Unable to seed gym'); return 1;
    }
  } };
}
