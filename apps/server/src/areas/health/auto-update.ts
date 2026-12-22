// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { auditEvents, forGym, lockGym, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { formatCount, type Clock } from '@plaingym/shared';
import { automaticUpdatesHealthDetailsSchema, instantSchema, type AutomaticUpdatesHealthDetails, type AutoUpdateRequestView,
  type AutoUpdateRequestResultView, type HealthTile, type UpdateChannel, type Updater } from '@plaingym/shared/contracts';
import messages from '../../../../../locales/en/health/auto-update.json' with { type: 'json' };
import { createContextTranslator, currentFormattingLocale } from '../../core/language.js';
import { tenancyMode, type TenancyMode } from '../../core/tenancy.js';
import { createAutoUpdateSettings, requestLapsed, type AutoUpdateSettings, type UpdaterBehind } from '../settings/auto-update.js';
import { atOrPast, isOlderVersion } from './release-version.js';
import { healthProvider } from './status.js';
import { runningVersion } from './version.js';
import type { StaffProviderContext } from '../../core/interfaces/extensions.js';

const t = createContextTranslator({ 'health/auto-update': messages });
const count = (value: number) => formatCount(value, currentFormattingLocale());
export const autoUpdateMessage = (key: string, values?: Record<string, string>) => t('health/auto-update:' + key, values);
const message = autoUpdateMessage;
/** Each attempt the host's nightly updater reports is one audit row of the gym, newest last. */
export const autoUpdateAttemptAction = 'health.auto_update.attempted';
/**
 * An attempt that changed the running version or tried to (`updated`, `rolled_back` or `failed`) also gets a row under this
 * action, so the tile finds the last update however many nightly checks came after it.
 */
export const autoUpdateChangeAction = 'health.auto_update.changed';
const changeResults: readonly string[] = ['updated', 'rolled_back', 'failed'];
/**
 * Why an attempt installed nothing (`skipped`), went back to the previous version (`rolled_back`) or left a problem (`failed`).
 * `rolled_back` with `rollback_failed` is the recovery from a failed rollback: a later run started the previous version again.
 * `repeated_failure` skips a release that failed twice, until a newer patch is out or the owner retries it. On an install
 * following nightly prereleases (`UPDATE_CHANNEL=nightly`), `migrations_changed` skips a newer version that changes the
 * database, which waits for the owner's update; `invalid_update_channel` is an `UPDATE_CHANNEL` the updater doesn't know.
 * `waiting_for_stable` is an install back on stable releases that still runs a nightly prerelease: it waits for the next
 * stable minor release, which the owner installs by hand. Waiting is expected, so the tile reads it as healthy.
 * `not_offered` is an Update now request the updater container refused because the version isn't a newer release of
 * the install's channel (`deploy/update.sh --request`).
 */
export const autoUpdateReasons = {
  skipped: ['disabled', 'check_failed', 'backups_not_configured', 'restore_in_progress', 'no_signing_key', 'version_unknown',
    'release_list_unavailable', 'manifest_unavailable', 'manifest_invalid', 'signature_invalid', 'pull_failed', 'digest_mismatch',
    'image_check_failed', 'infrastructure_check_failed', 'migration_in_patch', 'snapshot_failed', 'rolled_back_version',
    'repeated_failure', 'own_app_image', 'invalid_update_channel', 'no_prerelease_key', 'migrations_changed',
    'waiting_for_stable', 'rollback_floor_above', 'release_key_copy_failed', 'not_offered'],
  rolled_back: ['startup_failed', 'health_check_failed', 'infrastructure_failed', 'interrupted', 'rollback_failed'],
  failed: ['rollback_failed'],
} as const;
type Reason = (typeof autoUpdateReasons)[keyof typeof autoUpdateReasons][number];
const allReasons = Object.values(autoUpdateReasons).flat() as [Reason, ...Reason[]];
/** A release version as images label it: `v1.2.3`, or a development build such as `0.0.0-dev`. */
export const autoUpdateVersionSchema = z.string().max(64).regex(/^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
/** What the host's updater reports about one attempt. Each result names exactly the facts it can know. */
export const autoUpdateAttemptSchema = z.strictObject({
  attemptedAt: instantSchema,
  result: z.enum(['up_to_date', 'updated', 'skipped', 'rolled_back', 'failed']),
  reason: z.enum(allReasons).nullable(),
  fromVersion: autoUpdateVersionSchema.nullable(),
  toVersion: autoUpdateVersionSchema.nullable(),
  /**
   * How many automatic attempts at `toVersion` have failed so far, this one included (`rolled_back` and `failed`), or held
   * it back (`skipped` with `repeated_failure`). After the second the nightly run waits for a newer patch.
   */
  failures: z.int().min(1).max(999).optional(),
  /** For a recovery from a failed rollback: when the update stopped the app, so the site was down from then. */
  downAt: instantSchema.optional(),
}).superRefine((value, context) => {
  const reasons: readonly string[] = value.result in autoUpdateReasons ? autoUpdateReasons[value.result as keyof typeof autoUpdateReasons] : [];
  if (reasons.length ? !value.reason || !reasons.includes(value.reason) : value.reason !== null)
    context.addIssue({ code: 'custom', path: ['reason'], message: 'The reason does not fit the result' });
  const needsBoth = ['updated', 'rolled_back', 'failed'].includes(value.result);
  if ((needsBoth || value.result === 'up_to_date') && !value.fromVersion)
    context.addIssue({ code: 'custom', path: ['fromVersion'], message: 'The running version is required' });
  if (needsBoth ? !value.toVersion : value.result === 'up_to_date' && value.toVersion !== null)
    context.addIssue({ code: 'custom', path: ['toVersion'], message: 'The target version does not fit the result' });
  const held = value.reason === 'repeated_failure';
  if (held ? !value.toVersion || (value.failures ?? 0) < 2 : value.failures !== undefined && value.result !== 'rolled_back' && value.result !== 'failed')
    context.addIssue({ code: 'custom', path: ['failures'], message: 'The failure count does not fit the result' });
  if (value.downAt !== undefined && (value.result !== 'rolled_back' || value.reason !== 'rollback_failed' || Date.parse(value.downAt) > Date.parse(value.attemptedAt)))
    context.addIssue({ code: 'custom', path: ['downAt'], message: 'The outage start does not fit the result' });
});
export type AutoUpdateAttempt = z.infer<typeof autoUpdateAttemptSchema>;

export interface AutoUpdateOptions { scope?: typeof forGym; settings?: AutoUpdateSettings; tenancy?: TenancyMode;
  state?: (context: StaffProviderContext) => Promise<AutoUpdateState>;
  /** What installs this server's updates; by default `UPDATER` from `env`. */
  updater?: Updater;
  /** Where the running version is read (`APP_VERSION`), to leave off the tile a request the server already reached. */
  env?: NodeJS.ProcessEnv;
  /** How long the app has been up, in milliseconds; by default this process's own uptime. */
  uptimeMs?: () => number }
/**
 * What installs this server's updates (`UPDATER`): `sidecar`, the updater container, only for exactly that value; anything
 * else, unset included, is the server's own `update.sh` (`host`).
 */
export function updaterMode(env: NodeJS.ProcessEnv): Updater {
  return (env.UPDATER ?? '').trim() === 'sidecar' ? 'sidecar' : 'host';
}
/**
 * The install's update channel (`UPDATE_CHANNEL`, which Compose passes from `.env`): `nightly` also offers nightly
 * prereleases. Anything else checks stable releases, as before the setting; the host's updater refuses a value it doesn't know.
 */
export function updateChannel(env: NodeJS.ProcessEnv): UpdateChannel {
  return (env.UPDATE_CHANNEL ?? '').trim() === 'nightly' ? 'nightly' : 'stable';
}
/**
 * The messages that name a step on the server. Where the updater container installs updates, each has its own
 * `<section>.sidecar.*` text, which names Update now, the updater container or the NAS guide's step instead.
 */
const sidecarKeys: ReadonlySet<string> = new Set(['tile.neverRun', 'tile.neverRunStale', 'tile.stale', 'tile.waitingForStable',
  'held.twice', 'held.times', 'hold.byHand', 'hold.badRepository', 'reason.repeated_failure', 'reason.migrations_changed',
  'reason.no_signing_key', 'reason.no_prerelease_key', 'reason.rollback_floor_above', 'reason.rollback_failed',
  'reason.release_key_copy_failed', 'reason.updateNow.rollback_floor_above', 'reason.updateNow.release_key_copy_failed']);
/**
 * The messages that speak of patch releases or of nightlies only. On the nightly channel (`UPDATE_CHANNEL=nightly`), which
 * installs any newer release of its major, each has its own `<section>.nightly.*` text.
 */
const nightlyKeys: ReadonlySet<string> = new Set(['tile.off', 'tile.neverRun', 'retry.once', 'held.twice', 'held.times', 'hold.badRepository',
  'reason.repeated_failure', 'reason.rolled_back_version']);
/**
 * The refusals whose text promises that the next nightly check tries again. While an Update now request is pending, the
 * nightly run won't install a minor or major release, so each has its own `<section>.pending.*` text with no such promise.
 */
const pendingKeys: ReadonlySet<string> = new Set(['reason.pull_failed', 'reason.release_key_copy_failed', 'reason.snapshot_failed',
  'reason.manifest_unavailable']);
interface StepVariants { updater?: Updater; channel?: UpdateChannel; pending?: boolean }
/**
 * A message's text for the install it is shown on: the variants that exist for its key, in the order sidecar, nightly,
 * pending, as `<section>.<variants>.<name>`; one the install has no combined text for falls back to the one without its last variant.
 */
function stepMessage(key: string, variants: StepVariants, values?: Record<string, string>) {
  const names = [variants.updater === 'sidecar' && sidecarKeys.has(key) ? 'sidecar' : '', variants.channel === 'nightly' && nightlyKeys.has(key) ? 'nightly' : '',
    variants.pending && pendingKeys.has(key) ? 'pending' : ''].filter(Boolean);
  const dot = key.indexOf('.');
  for (let used = names.length; used > 0; used -= 1) {
    const candidate = key.slice(0, dot) + '.' + names.slice(0, used).join('.') + key.slice(dot);
    if (Object.hasOwn(messages, candidate)) return message(candidate, values);
  }
  return message(key, values);
}
/**
 * The text of a message that has a sidecar variant, for the install's updater; the one the updater doesn't use falls back to
 * the host's. `channel` matters only to a message that has a nightly variant too.
 */
export const autoUpdateStepMessage = (key: string, updater: Updater, values?: Record<string, string>, channel?: UpdateChannel) =>
  stepMessage(key, { updater, ...channel ? { channel } : {} }, values);
/** Records and reads the host updater's attempts; the switch itself lives with the gym's settings. */
/** What the tile reads: the latest attempts (newest first), the last change, and when a restore last replaced the database. */
export interface AutoUpdateHistory { attempts: AutoUpdateAttempt[]; lastChange: AutoUpdateAttempt | null; restoredAt: string | null }
export function createAutoUpdateAttempts(options: Pick<AutoUpdateOptions, 'scope'> & { clock: Clock }) {
  const scope = options.scope ?? forGym;
  const latestRows = (tx: Transaction, action = autoUpdateAttemptAction, limit = 5, since: Date | null = null) =>
    tx.select({ after: auditEvents.after }).from(auditEvents)
      .where(and(eq(auditEvents.action, action), eq(auditEvents.targetType, 'auto_update'), since ? gt(auditEvents.occurredAt, since) : undefined))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.targetId)).limit(limit);
  const parse = (rows: { after: unknown }[]) => {
    const seen = new Set<string>();
    return rows.flatMap(row => {
      const parsed = autoUpdateAttemptSchema.safeParse(row.after);
      if (!parsed.success || seen.has(parsed.data.attemptedAt)) return [];
      seen.add(parsed.data.attemptedAt);
      return [parsed.data];
    });
  };
  /**
   * Attempts recorded before the latest restore came from the server the backup was taken on: its updater, its images and
   * its version history are not this install's, so they are left out.
   */
  async function history(gymId: string): Promise<AutoUpdateHistory> {
    return scope(gymId, async (tx) => {
      const [restore] = await tx.select({ at: auditEvents.occurredAt }).from(auditEvents)
        .where(eq(auditEvents.action, 'restore.completed')).orderBy(desc(auditEvents.occurredAt)).limit(1);
      const since = restore?.at ?? null;
      const attempts = parse(await latestRows(tx, autoUpdateAttemptAction, 5, since));
      const [lastChange] = parse(await latestRows(tx, autoUpdateChangeAction, 1, since));
      return { attempts, lastChange: lastChange ?? null, restoredAt: since?.toISOString() ?? null };
    });
  }
  async function recent(gymId: string): Promise<AutoUpdateAttempt[]> {
    return (await history(gymId)).attempts;
  }
  return {
    recent,
    history,
    /**
     * The host sends a report again until the command succeeds (an owner notice that wasn't accepted fails it), so a
     * replay of a recent attempt (same instant) records nothing new, including concurrent command invocations.
     */
    async record(gymId: string, input: AutoUpdateAttempt): Promise<AutoUpdateAttempt> {
      const attempt = autoUpdateAttemptSchema.parse(input), now = options.clock.now();
      await scope(gymId, async (tx) => {
        // Lock before reading: otherwise both replays can see no audit and each insert one.
        await lockGym(tx, 'autoUpdateRecords', gymId);
        const replay = (await latestRows(tx)).some(row => autoUpdateAttemptSchema.safeParse(row.after).data?.attemptedAt === attempt.attemptedAt);
        if (replay) return;
        const row = { gymId, actorKind: 'system', targetType: 'auto_update', after: attempt, occurredAt: now } as const;
        await writeAudit(tx, { ...row, action: autoUpdateAttemptAction, targetId: uuidv7(now.getTime()) });
        if (changeResults.includes(attempt.result)) await writeAudit(tx, { ...row, action: autoUpdateChangeAction, targetId: uuidv7(now.getTime()) });
      });
      return attempt;
    },
    /** The latest recorded attempt; a row that no longer parses is skipped rather than failing the tile. */
    async latest(gymId: string): Promise<AutoUpdateAttempt | null> {
      return (await recent(gymId))[0] ?? null;
    },
  };
}
/** Hours without a reported attempt before the tile asks the owner to check the server's timer. */
export const staleAfterHours = 50;
/** Hours without a check from the updater container, which asks every few minutes, before the tile warns about it. */
export const checkInAfterHours = 24;
/**
 * How long the app must have been up before that warning: after the whole server was off for longer than a day, the
 * container's first checks can find no app yet, and it then waits a few minutes before it asks again.
 */
export const checkInGraceMs = 10 * 60_000;
/** Releases the updater refuses on purpose: installing one by hand would skip the checks that refused it. */
const refusedReasons: readonly string[] = ['signature_invalid', 'digest_mismatch', 'manifest_invalid', 'migration_in_patch'];
type Tile = Extract<HealthTile, { id: 'automatic_updates' }>;
/**
 * The owner's switch and the host updater's latest reported attempt: what decides whether a newer patch installs by itself.
 * `lastChange` is the latest attempt that updated, rolled back or failed, which the tile names beside a later check.
 * `recentAttempts` are the latest few, newest first (`attempt` and `previousAttempt` lead them), so the tile can tell
 * which of them one nightly run reported.
 */
export interface AutoUpdateState { enabled: boolean; attempt: AutoUpdateAttempt | null; previousAttempt?: AutoUpdateAttempt | null;
  recentAttempts?: AutoUpdateAttempt[]; lastChange?: AutoUpdateAttempt | null; firstSeen?: string; timezone?: string;
  /** When the updater last asked the app what to do, or since when this install has waited for its first time. */
  lastCheckIn?: string;
  /**
   * The owner's pending "Update now", and how the latest finished one ended (`areas/settings/auto-update.ts`), each with
   * the asking staff member's name (null once they're no longer on the gym's staff).
   */
  request?: AutoUpdateRequestView | null; lastRequest?: AutoUpdateRequestResultView | null;
  /** A request the updater didn't install within a day (`requestLapsed`): it is no longer pending, and `request` is null. */
  lapsedRequest?: AutoUpdateRequestView | null;
  /** Whether the updater container found that accounts other than the project folder's owner can write there. */
  folderWritable?: boolean;
  /** The updater container's release while its checks say it is older than the app's, and since when. */
  updaterBehind?: UpdaterBehind | null }
const transientReasons: readonly string[] = ['release_list_unavailable', 'manifest_unavailable', 'pull_failed', 'snapshot_failed', 'check_failed'];
const transient = (attempt: AutoUpdateAttempt | null | undefined) => attempt?.result === 'skipped' && transientReasons.includes(attempt.reason ?? '');
export function formatAutoUpdateTime(instant: string, timezone = 'UTC'): string {
  return new Intl.DateTimeFormat(currentFormattingLocale(), { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(instant));
}
/**
 * The stale check's text. The banner's is shorter on a server whose own timer runs the updater: it leaves the diagnostic
 * command to the updating guide the banner links, where the updater container's text names no command.
 */
function staleMessage(state: AutoUpdateState, updater: Updater = 'host', banner = false) {
  const time = state.attempt ? formatAutoUpdateTime(state.attempt.attemptedAt, state.timezone) : '';
  if (banner && updater === 'host') return state.attempt ? message('hold.stale', { time }) : message('hold.neverRunStale');
  return state.attempt ? autoUpdateStepMessage('tile.stale', updater, { time }) : autoUpdateStepMessage('tile.neverRunStale', updater);
}
/**
 * Reasons whose wording says the next nightly check tries again. Update now's own refusal ended the owner's request, and
 * the nightly run never installs a minor release, so for that run they say to ask again instead.
 */
const askAgainReasons: readonly string[] = ['pull_failed', 'rollback_floor_above', 'release_key_copy_failed', 'snapshot_failed', 'manifest_unavailable'];
/** Whether Update now's own run reported this skip: the request it ended as failed kept the attempt's time, and no new request is pending. */
function byUpdateNow(attempt: AutoUpdateAttempt, state: Pick<AutoUpdateState, 'request' | 'lastRequest'>) {
  if (state.request) return false;
  const last = state.lastRequest;
  return attempt.result === 'skipped' && last?.result === 'failed' && last.attemptedAt === attempt.attemptedAt;
}
/** The attempt's reason as a sentence; a release held after repeated failures says how many. */
function reasonText(attempt: AutoUpdateAttempt, state: Pick<AutoUpdateState, 'request' | 'lastRequest'>, updater: Updater, channel: UpdateChannel) {
  if (!attempt.reason) return '';
  const updateNow = askAgainReasons.includes(attempt.reason) && byUpdateNow(attempt, state);
  // A pending request ends at the updater's next check, which no nightly retry follows for a minor or major release.
  return stepMessage((updateNow ? 'reason.updateNow.' : 'reason.') + attempt.reason, { updater, channel, pending: !!state.request },
    { count: count(attempt.failures ?? 2) });
}
/**
 * Update now's refusal of a version the server already runs or has passed: a nightly run installed it or a newer one
 * after the request was read. Nothing is wrong, and the request ended as updated.
 */
const overtaken = (attempt: AutoUpdateAttempt | null | undefined) =>
  attempt?.result === 'skipped' && attempt.reason === 'not_offered' && atOrPast(attempt.fromVersion, attempt.toVersion);
/** Two messages as one; the first may end in a command rather than a full stop. */
const join = (first: string, second: string) => !second ? first : first + (first.endsWith('.') ? ' ' : '. ') + second;
/** After a failed automatic attempt: whether the next night tries the release again, or waits for a newer patch. */
function failureNote(attempt: AutoUpdateAttempt, updater: Updater, channel: UpdateChannel) {
  if (!attempt.failures || !attempt.toVersion || attempt.result === 'skipped') return '';
  if (attempt.failures === 1) return stepMessage('retry.once', { channel });
  return stepMessage(attempt.failures === 2 ? 'held.twice' : 'held.times', { updater, channel }, { to: attempt.toVersion, count: count(attempt.failures) });
}
/** What a nightly run reports after its own result: the newer versions it refused or held back that night. */
const followingReasons: readonly string[] = [...refusedReasons, 'migrations_changed'];
/** How long after the run's own result those can arrive: the updater reports each a second after the one before. */
const sameRunMs = 5 * 60_000;
function follows(later: AutoUpdateAttempt, earlier: AutoUpdateAttempt) {
  const gap = Date.parse(later.attemptedAt) - Date.parse(earlier.attemptedAt);
  return later.result === 'skipped' && followingReasons.includes(later.reason ?? '') && earlier.result !== 'up_to_date'
    && later.fromVersion === earlier.fromVersion && gap >= 0 && gap <= sameRunMs;
}
/**
 * The latest attempt and the results the same nightly run reported just before it, oldest first. After a rollback or a
 * failed later check, the run reports the newer versions it refused as their own results, so the tile leads with the
 * run's own result and names the refusals after it. After an update the refusals name the new version as the running
 * one, so they stand alone and the update shows as the last change.
 */
function sameRun(attempt: AutoUpdateAttempt, state: Omit<AutoUpdateState, 'enabled' | 'attempt'>): AutoUpdateAttempt[] {
  const recent = state.recentAttempts ?? (state.previousAttempt ? [attempt, state.previousAttempt] : [attempt]);
  const run = [attempt];
  for (const earlier of recent.slice(recent[0]?.attemptedAt === attempt.attemptedAt ? 1 : 0)) {
    // One run names each version once: the same version again is an earlier run, such as a --now rerun minutes later.
    if (!follows(run[0]!, earlier) || run.some(one => one.toVersion === earlier.toVersion)) break;
    run.unshift(earlier);
  }
  return run;
}
const severity: Record<Tile['status'], number> = { not_configured: 0, healthy: 0, unavailable: 1, warning: 1, error: 2 };
/** The last update beside a later check, so an update stays visible after the next night's "up to date". */
function lastChangeText(state: AutoUpdateState) {
  const change = state.lastChange;
  if (!change || (state.attempt ? sameRun(state.attempt, state) : []).some(one => one.attemptedAt === change.attemptedAt)) return '';
  const values = { from: change.fromVersion ?? '', to: change.toVersion ?? '', time: formatAutoUpdateTime(change.attemptedAt, state.timezone) };
  return message(change.result === 'updated' ? 'tile.lastUpdated' : change.result === 'failed' ? 'tile.lastFailed' : 'tile.lastRolledBack', values);
}
/**
 * Where the nightly update stands, as one verdict that both the Automatic updates tile and the update banner read:
 * `off` (the owner's switch), `never_run`, `stale` (no attempt for {@link staleAfterHours}: the timer is missing or stopped),
 * `resumed` (turned back on after a night it was off: the next check simply hasn't run), `ok` (nothing newer, installed,
 * or waiting for the next stable minor release after leaving the nightly channel), or `problem` (the last attempt
 * skipped, rolled back or failed).
 */
export type AttemptVerdict = 'off' | 'never_run' | 'stale' | 'resumed' | 'ok' | 'problem';
const waitingForStable = (attempt: AutoUpdateAttempt | null | undefined) => attempt?.result === 'skipped' && attempt.reason === 'waiting_for_stable';
export function classifyAttempt(state: AutoUpdateState, now: Date): AttemptVerdict {
  const attempt = state.attempt;
  if (!state.enabled) return 'off';
  if (!attempt) return state.firstSeen && now.getTime() - Date.parse(state.firstSeen) > staleAfterHours * 3_600_000 ? 'stale' : 'never_run';
  if (now.getTime() - Date.parse(attempt.attemptedAt) > staleAfterHours * 3_600_000) return 'stale';
  if (attempt.result === 'up_to_date' || attempt.result === 'updated' || waitingForStable(attempt) || overtaken(attempt)) return 'ok';
  return attempt.result === 'skipped' && attempt.reason === 'disabled' ? 'resumed' : 'problem';
}
export function describeAttempt(enabled: boolean, attempt: AutoUpdateAttempt | null, now: Date, metadata: Omit<AutoUpdateState, 'enabled' | 'attempt'> = {}, updater: Updater = 'host',
  channel: UpdateChannel = 'stable'): Pick<Tile, 'status' | 'message'> {
  const state = { ...metadata, enabled, attempt }, verdict = classifyAttempt(state, now);
  if (verdict === 'off') return { status: 'not_configured', message: stepMessage('tile.off', { channel }) };
  if (verdict === 'stale') {
    const error = attempt?.result === 'failed' || (attempt?.result === 'skipped' && refusedReasons.includes(attempt.reason ?? ''));
    if (error && attempt) {
      const last = describeAttempt(enabled, attempt, new Date(attempt.attemptedAt), metadata, updater, channel);
      return { status: 'error', message: join(last.message, staleMessage(state, updater)) };
    }
    return { status: 'warning', message: staleMessage(state, updater) };
  }
  if (!attempt) return { status: 'not_configured', message: stepMessage('tile.neverRun', { updater, channel }) };
  // A run that rolled back or failed a later check, then reported the newer versions it refused: its own result first.
  const run = sameRun(attempt, metadata);
  if (run.length > 1) return run.map(one => describeResult(one, verdict, metadata, updater, channel))
    .reduce((first, next) => ({ status: severity[next.status] > severity[first.status] ? next.status : first.status, message: join(first.message, next.message) }));
  return describeResult(attempt, verdict, metadata, updater, channel);
}
/** One attempt's own sentences and status, for a verdict that is neither `off` nor `stale`. */
function describeResult(attempt: AutoUpdateAttempt, verdict: AttemptVerdict, metadata: Omit<AutoUpdateState, 'enabled' | 'attempt'>,
  updater: Updater, channel: UpdateChannel): Pick<Tile, 'status' | 'message'> {
  const versions = { from: attempt.fromVersion ?? '', to: attempt.toVersion ?? '' };
  const reason = reasonText(attempt, metadata, updater, channel), time = (instant: string) => formatAutoUpdateTime(instant, metadata.timezone);
  switch (attempt.result) {
    case 'up_to_date': return { status: 'healthy', message: message(channel === 'nightly' ? 'tile.upToDateNightly' : 'tile.upToDate', { version: versions.from }) };
    case 'updated': return { status: 'healthy', message: message('tile.updated', versions) };
    case 'rolled_back':
      // The update and its rollback failed, and a later run started the previous version again: say how long the site was down.
      if (attempt.reason === 'rollback_failed') return { status: 'warning', message: join(message(attempt.downAt ? 'tile.recovered' : 'tile.recoveredUntil',
        { ...versions, up: time(attempt.attemptedAt), ...attempt.downAt ? { down: time(attempt.downAt) } : {} }), failureNote(attempt, updater, channel)) };
      return { status: 'warning', message: join(message('tile.rolledBack', { ...versions, reason }), failureNote(attempt, updater, channel)) };
    case 'failed': return { status: 'error', message: join(message('tile.failed', { ...versions, reason }), failureNote(attempt, updater, channel)) };
    case 'skipped':
      // Turned back on after a night it was off: nothing is wrong, the next check simply hasn't run.
      if (verdict === 'resumed') return { status: 'not_configured', message: message('tile.resumed') };
      if (waitingForStable(attempt)) return { status: 'healthy', message: autoUpdateStepMessage('tile.waitingForStable', updater, versions) };
      if (overtaken(attempt)) return { status: 'healthy', message: message('tile.overtaken', versions) };
      return { status: refusedReasons.includes(attempt.reason ?? '') ? 'error' : 'warning',
        message: message(attempt.toVersion ? 'tile.skippedTarget' : 'tile.skipped', { ...versions, reason }) };
  }
}
/** Reads one gym's switch and attempts, recording its first observation when needed. */
export function createAutoUpdateStateReader(options: Pick<AutoUpdateOptions, 'scope' | 'settings'> = {}) {
  const scope = options.scope ?? forGym;
  return async (gymId: string, clock: Clock): Promise<AutoUpdateState> => {
    const settings = options.settings ?? createAutoUpdateSettings({ scope, clock });
    const [setting, history, recorded, request, checkIn, folderWritable, updaterBehind] = await Promise.all([settings.get(gymId),
      createAutoUpdateAttempts({ scope, clock }).history(gymId), settings.firstSeen(gymId), settings.namedRequest(gymId), settings.lastCheckIn(gymId),
      settings.folderWritable(gymId), settings.updaterBehind(gymId)]);
    const lapsed = !!request.request && requestLapsed(request.request, clock.now());
    const { attempts, lastChange, restoredAt } = history;
    const later = (first: string, second: string | null | undefined) => second && Date.parse(second) > Date.parse(first) ? second : first;
    // A restore brings the old server's first observation along: the grace for this install's first check starts at the restore.
    const firstSeen = later(recorded, restoredAt);
    // So does its last check-in. The updater's latest reported attempt counts as one too: with none kept yet, or only an old
    // one (the app was just updated from a version that doesn't keep it), the tile doesn't warn until the updater asks again.
    const lastCheckIn = later(checkIn ? later(checkIn, restoredAt) : firstSeen, attempts[0]?.attemptedAt);
    return { enabled: setting.enabled, timezone: setting.timezone, firstSeen, lastCheckIn, attempt: attempts[0] ?? null, previousAttempt: attempts[1] ?? null,
      recentAttempts: attempts, lastChange, request: lapsed ? null : request.request, lapsedRequest: lapsed ? request.request : null,
      lastRequest: request.lastRequest, folderWritable, updaterBehind };
  };
}
/** The health service passes the same context to both tiles; a new request gets a fresh read. */
export function createRequestAutoUpdateStateReader(read = createAutoUpdateStateReader()) {
  const requests = new WeakMap<StaffProviderContext, Promise<AutoUpdateState>>();
  return (context: StaffProviderContext) => {
    let result = requests.get(context);
    if (!result) { result = read(context.gymId, context.clock); requests.set(context, result); }
    return result;
  };
}
export const requestAutoUpdateState = createRequestAutoUpdateStateReader();
/**
 * Why a newer patch release will not install by itself, as sentences that also say what to do, or null when tonight's check
 * is expected to install it. The owner's switch and a stopped timer hold every patch back, and the by-hand update is the
 * step. A skipped, rolled back or failed attempt holds back only the release it was about (`isOlder` says whether its
 * target is older than the newest release, which tonight's check tries instead); the reason says what to do, and for a
 * release the updater refused on purpose, not to install it by hand. A new install gets time for its first check. Where
 * the updater container installs updates (`updater` is `sidecar`), the step is Update now in Settings → Updates instead,
 * except while the updater has gone quiet: Update now waits for that updater too, so the by-hand update stays the step.
 * `byHand` keeps that step where Update now offers another version than the held one. A hold for a database change lasts,
 * whatever newer version is offered, while the server still runs (`running`) the version that attempt started from.
 */
export function patchHoldReason(state: AutoUpdateState, now: Date, isOlder: (version: string) => boolean, updater: Updater = 'host', running?: string,
  byHand = false, channel: UpdateChannel = 'stable'): string | null {
  const verdict = classifyAttempt(state, now), attempt = state.attempt;
  const byHandStep = autoUpdateStepMessage('hold.byHand', updater);
  const step = updater === 'sidecar' && !byHand ? message('hold.updateNow') : byHandStep;
  // One sentence before the step, not the tile's two, so the banner stays short.
  if (verdict === 'off') return message('hold.off') + ' ' + step;
  if (verdict === 'stale') {
    const refused = attempt?.result === 'skipped' && refusedReasons.includes(attempt.reason ?? '') && (!attempt.toVersion || !isOlder(attempt.toVersion));
    return staleMessage(state, updater, true) + ' ' + (refused ? reasonText(attempt, state, updater, channel) + ' ' + message('hold.wait') : byHandStep);
  }
  // Healthy on the tile, but no release installs by itself until the next stable minor one, which the owner installs.
  if (verdict === 'ok' && attempt && waitingForStable(attempt)) return reasonText(attempt, state, updater, channel);
  const sameFrom = !!running && !!attempt?.fromVersion && atOrPast(attempt.fromVersion, running) && atOrPast(running, attempt.fromVersion);
  const dropped = attempt?.reason === 'migrations_changed'
    ? (running ? !sameFrom : Boolean(attempt.toVersion && isOlder(attempt.toVersion)))
    : Boolean(attempt?.toVersion && isOlder(attempt.toVersion));
  if (verdict !== 'problem' || !attempt?.reason || dropped) return null;
  if (transient(attempt) && !transient(state.previousAttempt)) return null;
  // A recovery from a failed rollback says what happened; the release itself is held like any other rollback.
  const reason = attempt.result === 'rolled_back' && attempt.reason === 'rollback_failed' ? message('reason.recovered') : reasonText(attempt, state, updater, channel);
  return join(reason + (refusedReasons.includes(attempt.reason) ? ' ' + message('hold.wait') : ''), failureNote(attempt, updater, channel));
}
/**
 * The owner's "Update now" beside the attempts: a pending request says it waits for the updater; a finished one is named
 * while the attempt that finished it is the one the tile shows (the latest, or the last change), whose own text says how it
 * went. An attempt is matched by its time, which the request kept when it finished. A pending request the server already
 * reached (`running` is its version or a newer one) isn't named: the updater's next check ends it as updated. One that
 * lapsed says so, and to ask again or dismiss it, until an owner dismisses it, a new request replaces it or the server
 * reaches its version; on a server that no longer uses the updater container there is nowhere to ask, so it isn't named.
 */
function requestText(state: AutoUpdateState, running: string, updater: Updater) {
  const time = (instant: string) => formatAutoUpdateTime(instant, state.timezone);
  const name = (request: AutoUpdateRequestView) => request.requestedByName ?? message('requester.removed');
  const open = state.request ?? (updater === 'sidecar' ? state.lapsedRequest : null);
  if (open) return atOrPast(running, open.version) ? ''
    : message(state.request ? 'tile.requestPending' : 'tile.requestLapsed', { version: open.version, name: name(open), time: time(open.requestedAt) });
  const last = state.lastRequest, shown = [state.attempt, state.lastChange].map(one => one?.attemptedAt);
  return last && shown.includes(last.attemptedAt)
    ? message('tile.requestFinished', { version: last.version, name: name(last), time: time(last.requestedAt) }) : '';
}
/**
 * The tile's text and status with a warning once the updater container hasn't asked the app anything for
 * {@link checkInAfterHours}. It shows with the owner's switch off too, since Update now waits for the same container. A
 * stale check already says to look at the container, and the server's own timer has only that stale check. An app up for
 * less than {@link checkInGraceMs} doesn't warn yet; the 24 hours count on.
 */
function withCheckIn(described: Pick<Tile, 'status' | 'message'>, state: AutoUpdateState, now: Date, updater: Updater, uptimeMs: number): Pick<Tile, 'status' | 'message'> {
  if (updater !== 'sidecar' || !state.lastCheckIn || uptimeMs < checkInGraceMs
    || now.getTime() - Date.parse(state.lastCheckIn) <= checkInAfterHours * 3_600_000 || classifyAttempt(state, now) === 'stale') return described;
  return { status: described.status === 'error' ? 'error' : 'warning',
    message: join(described.message, message('tile.checkInMissing', { time: formatAutoUpdateTime(state.lastCheckIn, state.timezone) })) };
}
/**
 * The tile with a warning while the updater container finds that accounts other than the project folder's owner can write
 * there: the folder's compose.yaml and .env decide what the server runs. It shows with the owner's switch off too, and
 * stops no update.
 */
function withFolder(described: Pick<Tile, 'status' | 'message'>, state: AutoUpdateState, updater: Updater): Pick<Tile, 'status' | 'message'> {
  if (updater !== 'sidecar' || !state.folderWritable) return described;
  return { status: described.status === 'error' ? 'error' : 'warning', message: join(described.message, message('tile.folderWritable')) };
}
/** Hours an updater container older than the app stays unnamed: its own move follows each update within minutes. */
export const updaterBehindAfterHours = 1;
/**
 * The tile with a warning while the updater container runs an older release than the app (`running`): its move with an
 * update didn't happen, or one of the install's own Compose files names its image. It checks new releases with that
 * older release's rules and signing keys. It shows with the owner's switch off too, and stops no update.
 */
function withUpdaterBehind(described: Pick<Tile, 'status' | 'message'>, state: AutoUpdateState, now: Date, running: string, updater: Updater): Pick<Tile, 'status' | 'message'> {
  const behind = state.updaterBehind;
  if (updater !== 'sidecar' || !behind || !isOlderVersion(behind.version, running)
    || now.getTime() - Date.parse(behind.since) <= updaterBehindAfterHours * 3_600_000) return described;
  return { status: described.status === 'error' ? 'error' : 'warning',
    message: join(described.message, message('tile.updaterBehind', { updater: behind.version.replace(/^v/, ''), version: running.replace(/^v/, '') })) };
}
/** The `automatic_updates` health tile: the owner's switch and the host updater's latest reported attempt. */
export function createAutoUpdateHealthProvider(options: AutoUpdateOptions = {}) {
  const readState = options.state ?? (options.scope || options.settings ? createRequestAutoUpdateStateReader(createAutoUpdateStateReader(options)) : requestAutoUpdateState);
  return healthProvider('automatic_updates', async (context) => {
    const checkedAt = context.clock.now().toISOString();
    if ((options.tenancy ?? tenancyMode()) === 'multi')
      return { id: 'automatic_updates', status: 'not_configured', checkedAt, details: null, message: message('tile.multi') };
    const state = await readState(context), { enabled, attempt } = state;
    // The attempt the message leads with: a run's own result, not the refusals it reported a second later.
    const lead = attempt ? sameRun(attempt, state)[0]! : null;
    const details: AutomaticUpdatesHealthDetails = automaticUpdatesHealthDetailsSchema.parse({ enabled,
      lastAttemptAt: lead?.attemptedAt ?? null, result: lead?.result ?? 'never_run',
      fromVersion: lead?.fromVersion ?? null, toVersion: lead?.toVersion ?? null });
    const env = options.env ?? process.env, updater = options.updater ?? updaterMode(env);
    const now = context.clock.now(), running = runningVersion(env).version.trim(), uptimeMs = options.uptimeMs?.() ?? process.uptime() * 1000;
    const checkedIn = withCheckIn(describeAttempt(enabled, attempt, now, state, updater, updateChannel(env)), state, now, updater, uptimeMs);
    const described = withUpdaterBehind(withFolder(checkedIn, state, updater), state, now, running, updater);
    return { id: 'automatic_updates', checkedAt, details, ...described, message: join(join(described.message, lastChangeText(state)), requestText(state, running, updater)) };
  });
}
