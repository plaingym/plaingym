// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { clock } from '../core/clock.js';
import { tenancyMode } from '../core/tenancy.js';
import { createOperatorHostnameService, type OperatorHostnameService } from '../areas/operator/hostnames.js';
import type { GymsSubcommand } from './gyms.js';

const usage = ['gyms hostnames add <gym-id> <hostname>', 'gyms hostnames verify <gym-id> <hostname>',
  'gyms hostnames remove <gym-id> <hostname>'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `gyms hostnames add|verify|remove <gym-id> <hostname>`: the operator API's hostname actions, through the same service
 * and with the same answers. It prints the hostname as JSON (`{"removed":true}` for remove), or the refusal's message.
 */
export function createHostnamesSubcommand(service?: () => OperatorHostnameService): GymsSubcommand {
  return { name: 'hostnames', usage, async run(args, io) {
    const [action, gymId, hostname] = args;
    if (args.length !== 3 || (action !== 'add' && action !== 'verify' && action !== 'remove')) {
      io.stderr('Usage: ' + usage.join('\n       ')); return 2;
    }
    try {
      if (!service && tenancyMode() !== 'multi') throw new AppError('forbidden', 'Hostnames require TENANCY=multi');
      if (!uuid.test(gymId!)) throw new AppError('not_found', 'Not found.');
      const hostnames = service ? service() : createOperatorHostnameService({ scope: forGym, clock, fetch: globalThis.fetch.bind(globalThis) });
      if (action === 'remove') { await hostnames.remove(gymId!, hostname!); io.stdout(JSON.stringify({ removed: true })); return 0; }
      io.stdout(JSON.stringify(await hostnames[action](gymId!, hostname!))); return 0;
    } catch (error) {
      if (!(error instanceof AppError)) { io.stderr('Unable to change the hostname'); return 1; }
      const reason = error.details?.reason?.[0];
      io.stderr(reason ? `${error.message} (${reason})` : error.message); return 1;
    }
  } };
}

/** The `gyms` subcommands for a gym's hostnames, matching the operator API's hostname actions. */
export const subcommands: readonly GymsSubcommand[] = [createHostnamesSubcommand()];
