// SPDX-License-Identifier: AGPL-3.0-only
import { forSystem } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { gymTimezoneSchema, currencySchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../core/clock.js';
import { normalizeHostname, tenancyMode, type TenancyMode } from '../core/tenancy.js';
import { finishGymBootstrap, isReserveGymConflict, reserveGym, reserveGymConflict } from '../core/tenancy-bootstrap.js';
import { parseEncryptionKey } from '../core/secrets.js';
import { createDefaultOwnerService, type ProvisionOwner, type OwnerBootstrapResult } from '../areas/staff/auth.owner.js';
import { assertDomainName } from '../areas/operator/hostnames.js';
import type { Command, CommandIO } from './index.js';
import { subcommands as hostnameSubcommands } from './gyms-hostnames.js';
import { subcommands as statusSubcommands } from './gyms-status.js';
import { subcommands as deleteSubcommands } from './gyms-delete.js';
import { subcommands as qrKeySubcommands } from './gyms-qr-key.js';
import { subcommands as restoredSubcommands } from './gyms-restored.js';
export interface CreateGymInput { name: string; slug: string; hostname: string; ownerEmail: string; timezone: string; currency: string; }
export type CreateGymResult = { gymId: string } & OwnerBootstrapResult;
const demoRefusal = () => new AppError('forbidden', 'Create demo gyms through the sandbox entry page');
/**
 * Creates a gym and its first owner's sign-in, for `gyms create` and the operator API alike: an operator action either
 * way, so its `gym.created`, `auth.user_created` and `auth.owner_provisioned` audit rows name the `operator` actor. An
 * identical repeat resumes a create whose owner step or email failed. Once the owner was made it only sends the link;
 * once the link went out too, or when that person has no role there any more, it answers a conflict and grants and sends
 * nothing. A new gym's hostname is a domain name with a dot, never an IP address. `demo` defaults to `DEMO_MODE`, which
 * refuses.
 */
export function createGymService(options: { mode?: TenancyMode; demo?: boolean; system?: typeof forSystem; clock?: Clock; key: Buffer;
  provisionOwner: ProvisionOwner }) {
  const mode = options.mode ?? tenancyMode(), system = options.system ?? forSystem, clock = options.clock ?? defaultClock;
  const demo = options.demo ?? process.env.DEMO_MODE === 'true';
  return async (input: CreateGymInput): Promise<CreateGymResult> => {
    if (mode !== 'multi') throw new AppError('forbidden', 'Gym creation requires TENANCY=multi');
    if (demo) throw demoRefusal();
    const hostname = normalizeHostname(input.hostname), email = input.ownerEmail.trim().toLowerCase();
    if (!hostname || !input.name.trim() || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.slug) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new AppError('invalid_request', 'Invalid gym details');
    const zone = gymTimezoneSchema.safeParse(input.timezone);
    if (!zone.success) throw new AppError('invalid_request', 'Use UTC or a region such as America/Vancouver for the timezone');
    const money = currencySchema.safeParse(input.currency);
    if (!money.success) throw new AppError('invalid_request', 'Use a three-letter currency code such as CAD for the currency');
    const timezone = zone.data, currency = money.data;
    const gymId = await reserveGym({ ...input, name: input.name.trim(), hostname, ownerEmail: email, timezone, currency },
      { system, clock, key: options.key, actor: { kind: 'operator' }, checkHostname: assertDomainName });
    // The reservation commits before identity/owner creation. Identical retries resume it until the owner step and its
    // email succeed, or the owner step answers that the gym was already created; account and owner writes share a second transaction, and the finished mark a third.
    const finish = () => finishGymBootstrap(gymId, { system, clock });
    const owner = await options.provisionOwner({ gymId, email, name: input.name.trim(), origin: 'https://' + hostname, actor: { kind: 'operator' } })
      .catch(async (error: unknown) => {
        // Finished as well, or a later repeat would send a link once staff give that person a role again.
        if (isReserveGymConflict(error, reserveGymConflict.alreadyCreated)) await finish();
        throw error;
      });
    await finish();
    return { gymId, ...owner };
  };
}
/**
 * One `gyms` subcommand, named by the argument after `gyms`; `run` gets the arguments after its name. Each answers with
 * the operator API action it matches, so an install can be run without the API.
 */
export interface GymsSubcommand {
  readonly name: string;
  /** One or more usage lines, each starting with `gyms <name>`. */
  readonly usage: readonly string[];
  run(args: readonly string[], io: CommandIO): Promise<number>;
}
const createUsage = 'gyms create <slug> <hostname> <owner-email> <name> <timezone> <currency>';
function createSubcommand(provision?: (input: CreateGymInput) => Promise<CreateGymResult>): GymsSubcommand {
  return { name: 'create', usage: [createUsage], async run(args, io) {
    if (args.length !== 6) { io.stderr('Usage: ' + createUsage); return 2; }
    try {
      // Before the default service reads the encryption key; the service refuses on its own too.
      if (process.env.DEMO_MODE === 'true') throw demoRefusal();
      const create = provision ?? createGymService({ key: parseEncryptionKey(process.env.APP_ENCRYPTION_KEY ?? ''), provisionOwner: createDefaultOwnerService() });
      const result = await create({ slug: args[0]!, hostname: args[1]!, ownerEmail: args[2]!, name: args[3]!, timezone: args[4]!, currency: args[5]! });
      io.stdout(JSON.stringify(result)); return 0;
    } catch (error) { io.stderr(error instanceof AppError ? error.message : 'Unable to create gym'); return 1; }
  } };
}
/** `gyms create` and every other `gyms` subcommand; an unknown or missing one prints every usage line. */
export function createGymsCommand(provision?: (input: CreateGymInput) => Promise<CreateGymResult>,
  others: readonly GymsSubcommand[] = [...hostnameSubcommands, ...statusSubcommands, ...deleteSubcommands, ...qrKeySubcommands,
    ...restoredSubcommands]): Command {
  const subcommands = [createSubcommand(provision), ...others];
  if (new Set(subcommands.map((entry) => entry.name)).size !== subcommands.length) throw new Error('Duplicate gyms subcommand');
  return { id: 'gyms', description: 'Create and run the gyms of a multi-gym install', async run(args, io) {
    const subcommand = subcommands.find((entry) => entry.name === args[0]);
    if (!subcommand) { io.stderr('Usage: ' + subcommands.flatMap((entry) => entry.usage).join('\n       ')); return 2; }
    return subcommand.run(args.slice(1), io);
  } };
}
export const commands: readonly Command[] = [createGymsCommand()];
