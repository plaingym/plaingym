// SPDX-License-Identifier: AGPL-3.0-only
import { isConnectionError } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { instantSchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../core/clock.js';
import { tenancyMode, type TenancyMode } from '../core/tenancy.js';
import { withRestoredGyms, type GymCheckStatus, type RestoredGym, type RestoreOutcome } from '../areas/health/restore.gyms.js';
import type { GymsSubcommand } from './gyms.js';

const usage = ['gyms restored <moment> --confirm', 'gyms restored --status'];
const example = '2026-12-21T09:30:00Z';
/** The moment the database was restored to, to the millisecond below it. */
function restoredMoment(value: string, clock: Clock): Date {
  if (!instantSchema.safeParse(value).success)
    throw new AppError('invalid_request', `Give the moment the database was restored to as a date and time with its time zone, such as ${example}`);
  const moment = new Date(value);
  if (moment > clock.now()) throw new AppError('invalid_request', 'The moment the database was restored to is in the future');
  return moment;
}
/** 3 when a gym needs a person, 4 when only checks the running app will still make are left, else 0. A `deleting` gym never counts. */
function statusCode(found: readonly GymCheckStatus[]): number {
  const kept = found.filter(gym => gym.status !== 'deleting');
  if (kept.some(gym => gym.check === 'needs_attention' || gym.check === 'not_covered')) return 3;
  // A suspended gym's check waits until it is resumed, and it charges nobody meanwhile.
  return kept.some(gym => gym.check === 'waiting' && gym.status === 'active') ? 4 : 0;
}

/**
 * Names a gym left as it is because of an earlier run with the same moment, unless its check from that moment still
 * waits: a database restored again since looks the same, so nothing shows that the gym can't charge twice.
 */
function nameUnproven(gym: RestoredGym | RestoreOutcome, io: Parameters<GymsSubcommand['run']>[1]): boolean {
  if ((gym.result !== 'already_done' && gym.result !== 'created_since') || gym.waiting) return false;
  io.stderr(`Gym ${gym.gymId} (${gym.slug}) ${gym.result === 'already_done' ? 'was already covered for this moment' : 'was created after this moment was first covered'}, at ${gym.coveredAt}`);
  return true;
}
const unprovenAdvice = (count: number) => `${count} gyms are left as they are, because of an earlier run with this moment. If the database was restored again since that run, they may charge members for payments it has forgotten: don't start the app; run this command with another moment, slightly earlier. If it wasn't, they need nothing more.`;

/**
 * `gyms restored <moment> --confirm`: after a multi-gym database was restored outside the app, turns billing, member
 * emails and member texts off in every gym and queues each gym's payment check from that moment, as the app's own
 * restore does for a single gym. Without `--confirm` it says what it would do, changes nothing and exits 2. It prints
 * one JSON line for each gym, and running it again with the same moment finishes an interrupted run. It exits 3 when
 * an earlier run with that moment is all that says a gym is safe, which a second restore would make untrue.
 * `gyms restored --status` prints each gym's switches and check.
 */
export function createRestoredSubcommand(options: { mode?: TenancyMode; clock?: Clock; databaseUrl?: string;
  /** For tests: see `RestoredGymsOptions`. */
  sessions?: () => Promise<number>; drainMilliseconds?: number } = {}): GymsSubcommand {
  const { mode: fixedMode, clock = defaultClock, databaseUrl: fixedUrl, ...rest } = options;
  return { name: 'restored', usage, async run(args, io) {
    const [first, confirm] = args, status = first === '--status';
    if (!first || args.length > (status ? 1 : 2) || (confirm !== undefined && confirm !== '--confirm') || (!status && first.startsWith('--'))) {
      io.stderr('Usage: ' + usage.join('\n       ')); return 2;
    }
    let mode: TenancyMode;
    // Nothing has started: name the setting rather than suggest a retry.
    try { mode = fixedMode ?? tenancyMode(); } catch (error) {
      io.stderr(`Check the install's settings: ${error instanceof Error ? error.message : 'unreadable'}`); return 1;
    }
    const print = (line: object) => { io.stdout(JSON.stringify(line)); };
    try {
      if (mode !== 'multi') throw new AppError('forbidden', "This command requires TENANCY=multi; a single-gym install's own restore does the same");
      const databaseUrl = fixedUrl ?? process.env.DATABASE_URL;
      if (!databaseUrl) throw new AppError('invalid_request', 'Set DATABASE_URL');
      const services = { ...rest, clock, databaseUrl };
      if (status) {
        const found = await withRestoredGyms(services, restored => restored.status());
        for (const gym of found) print(gym);
        return statusCode(found);
      }
      const moment = restoredMoment(first, clock);
      if (confirm !== '--confirm') {
        const planned = await withRestoredGyms(services, restored => restored.preview(moment));
        for (const gym of planned) print(gym);
        const count = planned.filter(gym => gym.result === 'to_turn_off').length;
        const left = planned.filter(gym => nameUnproven(gym, io)).length;
        if (left) io.stderr(unprovenAdvice(left));
        io.stderr(`Billing, member emails and member texts would be turned off in ${count} of ${planned.length} gyms, and each gym's payments since ${moment.toISOString()} checked against Stripe. Nothing changed; run the same command with --confirm to do it.`);
        return 2;
      }
      let failed = 0, left = 0;
      await withRestoredGyms(services, restored => restored.run(moment, outcome => {
        if (outcome.result === 'failed') { failed++; io.stderr(`Gym ${outcome.gymId} (${outcome.slug}) failed: ${outcome.reason}`); }
        if (nameUnproven(outcome, io)) left++;
        print(outcome);
      }));
      if (left) io.stderr(unprovenAdvice(left));
      if (failed) { io.stderr(`${failed} gyms failed and may still charge and message members: don't start the app; run the same command again`); return 1; }
      if (left) return 3;
      io.stderr("Billing, member emails and member texts stay off in each gym until its staff turn them on in Go live. Once the app runs, it checks each gym's payments against Stripe: gyms restored --status shows how far it is.");
      return 0;
    } catch (error) {
      io.stderr(error instanceof AppError ? error.message
        : isConnectionError(error) ? "The database connection failed; don't start the app until the same command succeeds"
          : status ? 'Unable to read the gyms' : "Unable to finish; don't start the app until the same command succeeds");
      return 1;
    }
  } };
}

/** The `gyms` subcommand for a multi-gym database restored outside the app. */
export const subcommands: readonly GymsSubcommand[] = [createRestoredSubcommand()];
