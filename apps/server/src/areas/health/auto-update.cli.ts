// SPDX-License-Identifier: AGPL-3.0-only
import { dirname } from 'node:path';
import { withStatementTimeout, type forGym } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { readableZone, timeZoneId } from '@plaingym/shared/time';
import type { Command } from '../../cli/index.js';
import { clock as defaultClock } from '../../core/clock.js';
import { restoreStagingDirectory } from '../../core/maintenance-credentials.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { listGyms, singleGymId, tenancyMode } from '../../core/tenancy.js';
import { createAutoUpdateSettings, requestLapsed, type AutoUpdateSettings } from '../settings/auto-update.js';
import { autoUpdateAttemptSchema, autoUpdateVersionSchema, createAutoUpdateAttempts, type AutoUpdateAttempt } from './auto-update.js';
import { createAutoUpdateNotices, retryableAutoUpdateNoticeError } from './auto-update.notices.js';
import { atOrPast, isOlderVersion } from './release-version.js';
import { backupsConfigured } from './restore.config.js';
import { RestoreGate } from './restore.gate.js';
import { runningVersion } from './version.js';

export interface AutoUpdateCommandOptions {
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  scope?: typeof forGym;
  resolveGymId?: () => Promise<string>;
  settings?: AutoUpdateSettings;
  /** Whether this install takes snapshots; the updater needs one before it changes anything. */
  backups?: () => Promise<boolean>;
  /** Whether a restore holds the install (its state file on the data volume). */
  restoring?: () => Promise<boolean>;
  /** Whether the setup wizard has created the install's gym yet. */
  hasGym?: () => Promise<boolean>;
  notify?: (gymId: string, attempt: AutoUpdateAttempt) => Promise<void>;
}
const usage = 'Usage: gym-app auto-update check [--folder loose|closed] [--updater VERSION] | gym-app auto-update record|notice --at INSTANT --result RESULT [--reason REASON] [--from VERSION] [--to VERSION] [--failures COUNT] [--down-at INSTANT] [--notice deferred] [--trigger request]';
const flags = { '--at': 'attemptedAt', '--result': 'result', '--reason': 'reason', '--from': 'fromVersion', '--to': 'toVersion',
  '--failures': 'failures', '--down-at': 'downAt' } as const;
/** How long a statement that keeps the check-in time may wait, such as for the gym row's lock, before it is given up. */
const checkInTimeoutMs = 2000;
/** What the updater container says about itself with `check`: each flag at most once, or null when they don't parse. */
function checkFlags(args: readonly string[]): { folderWritable?: boolean; updater?: string } | null {
  const said: { folderWritable?: boolean; updater?: string } = {};
  for (let index = 0; index < args.length; index += 2) {
    const value = args[index + 1];
    if (args[index] === '--folder' && said.folderWritable === undefined && (value === 'loose' || value === 'closed')) said.folderWritable = value === 'loose';
    else if (args[index] === '--updater' && said.updater === undefined && autoUpdateVersionSchema.safeParse(value).success) said.updater = value!;
    else return null;
  }
  return said;
}
/**
 * The stored zone as the host's zone files name it (`PST` is `America/Los_Angeles`, `america/denver` is
 * `America/Denver`); a name Temporal doesn't know goes out as `readableZone` gives it.
 */
function hostZone(timezone: string): string {
  try { return timeZoneId(timezone); }
  catch { return readableZone(timezone); }
}
/**
 * `gym-app auto-update`: the bridge between the host's nightly `update.sh --patch` and the app, which never holds the
 * Docker socket. The updater runs it in the app container (`docker compose exec`):
 *
 * * `check` prints `restore=…`, then (unless a restore holds the install) `setup=false` before the setup wizard has
 *   created the gym, or `enabled=…`, `backups=…`, the gym's `timezone=…` (named as the host's zone files are: an old three-letter name such as `PST` as the zone it stands for, and any other name in its canonical case) and `window_start=…` (the hour, 0 to 21, the
 *   owner's three-hour nightly window opens in that timezone), one `key=value` per line. While an owner's "Update now" is
 *   pending, a last line `request=…` names its version (`1.2.3`, as the update check offered it). When the app already
 *   runs that version or a newer one, the line is left out and the request ends as updated; it is left out too once the
 *   request is 24 hours old and has lapsed. After answering, it keeps the
 *   time the updater asked, which the health tile reads (a failure to keep it never fails the check). With `--folder`
 *   the updater container also says whether accounts other than the project folder's owner can write there (`loose`) or
 *   not (`closed`), which is kept with that time and which the health tile warns about. With `--updater` it names the
 *   release its own image came with; one older than this app's is kept too, and the tile warns once it stays so.
 * * `record` stores one attempt's result for the `automatic_updates` health tile; one that leaves the server at the
 *   requested version or past it ends the request as updated, one that rolled back from or failed at the requested
 *   version finishes it so, and so does a skip of it with `--trigger request` (a result of `update.sh --request`, Update
 *   now's own run). `--failures` is how many automatic
 *   attempts at the target release have failed so far, and `--down-at` when a recovered failed rollback's site went down.
 *   `--notice deferred` leaves delivery to the host's separate notice queue; `notice` sends without recording again.
 *
 * Single-gym installs only: an install serving several gyms has no updater timer.
 */
export function createAutoUpdateCommand(options: AutoUpdateCommandOptions = {}): Command {
  return { id: 'auto-update', description: 'Read the automatic update setting or record an attempt (for update.sh --patch)', async run(args, io) {
    const env = options.env ?? process.env;
    try {
      if (tenancyMode(env.TENANCY ?? 'single') !== 'single') { io.stderr('Automatic updates run only on a single-gym install'); return 1; }
      const staging = restoreStagingDirectory(env);
      const restoring = options.restoring ?? (async () => staging ? new RestoreGate(dirname(staging)).isClosed() : false);
      const resolveGymId = options.resolveGymId ?? (() => singleGymId());
      const settings = options.settings ?? createAutoUpdateSettings({ ...options.scope ? { scope: options.scope } : {}, clock: options.clock ?? defaultClock });
      const said = args[0] === 'check' ? checkFlags(args.slice(1)) : null;
      if (said) {
        // A restore may be replacing the database: answer before reading it.
        if (await restoring()) { io.stdout('restore=true'); return 0; }
        // A new install has no gym until the wizard's first step: nothing to update yet, and nothing wrong.
        if (!await (options.hasGym ?? (async () => (await listGyms()).length > 0))()) { io.stdout('restore=false\nsetup=false'); return 0; }
        const backups = options.backups ?? (() => backupsConfigured(parseEncryptionKey(env.APP_ENCRYPTION_KEY ?? '')));
        const gymId = await resolveGymId();
        const [setting, request] = await Promise.all([settings.get(gymId), settings.request(gymId)]);
        // The owner's pending "Update now", as the update check named it (`1.2.3`); the updater checks it against the signed
        // release manifest itself and never takes the app's word for it. Once this app already runs that version or a
        // newer one, however it got there, there is nothing to ask for: the request ends as updated. Ending it is only
        // tidying, so a failure to save leaves the answer as it is and the next recorded attempt ends it.
        const running = runningVersion(env).version.trim();
        const reached = !!request.request && atOrPast(running, request.request.version);
        // One older than a day has lapsed: an updater that starts again after a long stop never installs it by surprise.
        const pending = request.request && !reached && !requestLapsed(request.request, (options.clock ?? defaultClock).now()) ? request.request : null;
        if (reached) await settings.settleRequest(gymId, running).catch(() => false);
        io.stdout(['restore=false', 'setup=true', `enabled=${setting.enabled}`, `backups=${await backups()}`, `timezone=${hostZone(setting.timezone)}`,
          `window_start=${setting.windowStart}`, ...pending ? [`request=${pending.version}`] : []].join('\n'));
        // Health warns once an updater container stops asking. The answer is already out, and a failure to save changes nothing.
        // The updater waits for this command to exit, so a save stuck behind another session's lock is given up too.
        const updaterBehind = said.updater === undefined ? undefined : isOlderVersion(said.updater, running) ? said.updater : null;
        await withStatementTimeout(checkInTimeoutMs, () => settings.recordCheckIn(gymId, said.folderWritable, updaterBehind)).catch(() => undefined);
        return 0;
      }
      if (['record', 'notice'].includes(args[0] ?? '') && args.length % 2 === 1) {
        const input: Record<string, string | number | null> = { reason: null, fromVersion: null, toVersion: null }, seen = new Set<string>();
        let deferred = false, updateNow = false;
        for (let index = 1; index < args.length; index += 2) {
          if (args[index] === '--notice') {
            if (args[0] !== 'record' || args[index + 1] !== 'deferred' || deferred) { io.stderr(usage); return 2; }
            deferred = true;
            continue;
          }
          if (args[index] === '--trigger') {
            if (args[0] !== 'record' || args[index + 1] !== 'request' || updateNow) { io.stderr(usage); return 2; }
            updateNow = true;
            continue;
          }
          const key = flags[args[index] as keyof typeof flags], value = args[index + 1]!;
          if (!key || seen.has(key)) { io.stderr(usage); return 2; }
          seen.add(key);
          // The count is a number in the attempt; anything but plain digits stays text, which the schema refuses.
          input[key] = key === 'failures' && /^[0-9]{1,3}$/.test(value) ? Number(value) : value;
        }
        const attempt = autoUpdateAttemptSchema.safeParse(input);
        if (!attempt.success) { io.stderr('Invalid attempt: ' + attempt.error.issues.map((issue) => issue.path.join('.') || issue.message).join(', ')); return 2; }
        if (await restoring()) { io.stderr('A restore is in progress; nothing was recorded'); return 1; }
        const gymId = await resolveGymId();
        if (args[0] === 'record') {
          await createAutoUpdateAttempts({ ...options.scope ? { scope: options.scope } : {}, clock: options.clock ?? defaultClock })
            .record(gymId, attempt.data);
          // An attempt at the requested version (updated, rolled back or failed, or Update now's run refusing it) finishes
          // the owner's request. A replay finds it already finished and changes nothing.
          await settings.finishRequest(gymId, attempt.data, { updateNow });
          io.stdout('Recorded.');
        }
        if (!deferred) {
          try {
            await (options.notify ?? createAutoUpdateNotices({ env, ...options.scope ? { scope: options.scope } : {}, clock: options.clock ?? defaultClock }))(gymId, attempt.data);
          } catch (error) {
            // Delivery keys prevent resending accepted or uncertain mail. Retry only known temporary failures;
            // unexpected configuration, stored-data and custom-transport errors cannot clear unchanged.
            io.stderr(error instanceof Error ? error.message : 'Automatic update notice failed');
            if (retryableAutoUpdateNoticeError(error)) return 3;
          }
        }
        return 0;
      }
      io.stderr(usage);
      return 2;
    } catch (error) {
      io.stderr(error instanceof Error ? error.message : 'Automatic update command failed');
      return 1;
    }
  } };
}
export const commands: readonly Command[] = [createAutoUpdateCommand()];
