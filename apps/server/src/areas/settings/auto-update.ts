// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gyms, RevisionConflictError, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { autoUpdateRequestResultSchema, autoUpdateRequestSchema, cancelAutoUpdateRequestSchema, requestAutoUpdateRequestSchema,
  updateAutoUpdateSettingsRequestSchema, type AutoUpdateRequest, type AutoUpdateRequestResult, type AutoUpdateRequestResultView,
  type AutoUpdateRequestView, type CancelAutoUpdateRequest, type RequestAutoUpdateRequest,
  type UpdateAutoUpdateSettingsRequest } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { createStaffDirectory } from '../../infra/auth/staff-directory.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { atOrPast } from '../health/release-version.js';

/**
 * The owner's switch for automatic patch updates, kept in the gym's opaque settings as `automaticUpdates`. A gym
 * without the key has them on (the default). The switch carries its own revision, so saving it doesn't make the
 * other settings sections stale, and theirs don't make it stale. Beside it, `windowStart` is the hour (gym time) the
 * nightly three-hour window opens: 0 to 21, so the window never crosses midnight; anything else reads as 2.
 */
export interface AutoUpdateSetting { readonly enabled: boolean; readonly revision: number; readonly windowStart: number; readonly timezone: string }
export const defaultAutoUpdateWindowStart = 2;
function stored(settings: unknown): { enabled: boolean; revision: number; windowStart: number } {
  const value = (settings as { automaticUpdates?: { enabled?: unknown; revision?: unknown; windowStart?: unknown } } | null)?.automaticUpdates;
  const revision = typeof value?.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0 ? value.revision : 1;
  const start = value?.windowStart;
  const windowStart = typeof start === 'number' && Number.isInteger(start) && start >= 0 && start <= 21 ? start : defaultAutoUpdateWindowStart;
  return { enabled: value?.enabled !== false, revision, windowStart };
}
/**
 * The owner's "Update now", kept beside the switch as `automaticUpdateRequest: { revision, pending, last }`: the pending
 * request (or null) and how the latest finished one ended. It has its own revision, so a request neither moves nor
 * checks the switch's. A stored value that doesn't parse reads as none, at revision 1.
 */
export interface AutoUpdateRequestState { readonly revision: number; readonly request: AutoUpdateRequest | null; readonly lastRequest: AutoUpdateRequestResult | null }
/** The request state with who asked: `requestedByName` is null once that user is no longer on the gym's staff. */
export interface NamedAutoUpdateRequestState { readonly revision: number; readonly request: AutoUpdateRequestView | null;
  readonly lastRequest: AutoUpdateRequestResultView | null }
/**
 * Shown names of those `ids` who hold a staff role in the gym, read inside that gym (`createStaffDirectory().names`: the
 * profile name, then the sign-in name on a one-gym install, then the email). A user with no role there is left out.
 */
export type StaffNames = (gymId: string, ids: string[]) => Promise<readonly { id: string; displayName: string }[]>;
function storedRequest(settings: unknown): AutoUpdateRequestState {
  const value = (settings as { automaticUpdateRequest?: { revision?: unknown; pending?: unknown; last?: unknown } } | null)?.automaticUpdateRequest;
  const revision = typeof value?.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0 ? value.revision : 1;
  return { revision, request: autoUpdateRequestSchema.safeParse(value?.pending).data ?? null,
    lastRequest: autoUpdateRequestResultSchema.safeParse(value?.last).data ?? null };
}
/** How old the stored time of the updater's last check gets before another check replaces it. */
export const checkInIntervalMs = 30 * 60_000;
function storedCheckIn(settings: unknown): string | null {
  const value = (settings as { automaticUpdatesCheckedInAt?: unknown } | null)?.automaticUpdatesCheckedInAt;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}
/** Hours an "Update now" request waits for the updater before it lapses. */
export const requestLapsesAfterHours = 24;
/**
 * Whether a pending request is too old to act on: the updater didn't install it in time (it was stopped, say), so the
 * owner isn't expecting it any more. It is then no longer named to the updater and the settings page offers Update now
 * again; it stays stored until an owner dismisses it (`cancelRequest`), a new request replaces it or the server reaches
 * its version, so Health and the settings page can say it lapsed.
 */
export const requestLapsed = (request: AutoUpdateRequest, now: Date) =>
  now.getTime() - Date.parse(request.requestedAt) >= requestLapsesAfterHours * 3_600_000;
function storedFolderWritable(settings: unknown): boolean {
  return (settings as { automaticUpdatesFolderWritable?: unknown } | null)?.automaticUpdatesFolderWritable === true;
}
/** The release the updater container came with (`v1.2.3`), older than the app's, and since when its checks have said so. */
export interface UpdaterBehind { readonly version: string; readonly since: string }
function storedUpdaterBehind(settings: unknown): UpdaterBehind | null {
  const value = (settings as { automaticUpdatesUpdaterBehind?: { version?: unknown; since?: unknown } | null } | null)?.automaticUpdatesUpdaterBehind;
  return typeof value?.version === 'string' && typeof value.since === 'string' && Number.isFinite(Date.parse(value.since))
    ? { version: value.version, since: value.since } : null;
}
/** A version as the updater reports it (`v1.2.3`) in the update check's form (`1.2.3`). */
const bareVersion = (version: string) => version.replace(/^v/, '');
/** The results that end an attempt at a requested version: the updater tried it, so the request is done. */
const finishingResults = ['updated', 'rolled_back', 'failed'] as const;
async function readGym(tx: Transaction, gymId: string, lock: boolean) {
  const query = tx.select({ settings: gyms.settings, timezone: gyms.timezone }).from(gyms).where(eq(gyms.id, gymId));
  // The settings sections that rewrite `settings` (backups, setup) hold this row lock too, so no save is lost.
  const [row] = await (lock ? query.for('update') : query);
  if (!row) throw new AppError('not_found', 'Gym not found');
  return row;
}
export function createAutoUpdateSettings(options: { scope?: typeof forGym; clock?: Clock; staffNames?: StaffNames } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  let directory: StaffNames | undefined;
  const staffNames: StaffNames = (gymId, ids) => (options.staffNames ?? (directory ??= createStaffDirectory().names))(gymId, ids);
  /**
   * Adds who asked to a request state. The names are read in their own gym transaction after the state's (a read-only
   * display, so a staff change in between only shows the newer name).
   */
  async function nameRequest(gymId: string, state: AutoUpdateRequestState): Promise<NamedAutoUpdateRequestState> {
    const ids = [...new Set([state.request?.requestedBy, state.lastRequest?.requestedBy].filter(id => id !== undefined))];
    const names = new Map((ids.length ? await staffNames(gymId, ids) : []).map(row => [row.id, row.displayName]));
    const named = <T extends AutoUpdateRequest>(request: T | null) => request && { ...request, requestedByName: names.get(request.requestedBy) ?? null };
    return { revision: state.revision, request: named(state.request), lastRequest: named(state.lastRequest) };
  }
  const service = {
    /** Install observation is independent of the owner's switch revision. */
    async firstSeen(gymId: string): Promise<string> {
      const recorded = (settings: unknown) => {
        const value = (settings as Record<string, unknown> | null)?.automaticUpdatesFirstSeen;
        return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
      };
      // Once it is stored, a read takes no row lock: health and banner reads never wait on, or hold up, a settings save.
      const seen = recorded((await scope(gymId, tx => readGym(tx, gymId, false))).settings);
      if (seen) return seen;
      return scope(gymId, async (tx) => {
        const row = await readGym(tx, gymId, true);
        const settings = row.settings as Record<string, unknown>;
        const previous = recorded(settings);
        if (previous) return previous;
        const now = clock.now(), firstSeen = now.toISOString();
        await tx.update(gyms).set({ settings: { ...settings, automaticUpdatesFirstSeen: firstSeen }, updatedAt: now })
          .where(eq(gyms.id, gymId));
        await writeAudit(tx, { gymId, actorKind: 'system', action: 'settings.automatic_updates.first_seen',
          targetType: 'gym', targetId: gymId, after: { firstSeen }, occurredAt: now });
        return firstSeen;
      });
    },
    /** When the updater last asked `gym-app auto-update check`, to within {@link checkInIntervalMs}; null before its first. */
    async lastCheckIn(gymId: string): Promise<string | null> {
      return storedCheckIn((await scope(gymId, tx => readGym(tx, gymId, false))).settings);
    },
    /**
     * Keeps the time the updater asked, beside the switch as `automaticUpdatesCheckedInAt`. The updater container asks
     * every few minutes, so a time stored within the last {@link checkInIntervalMs} stays and nothing is locked or
     * written. Like a kiosk device's last-seen time it is a sign of life, not a change to the gym: it writes no audit
     * row and moves neither a revision nor the gym's `updatedAt`.
     *
     * `folderWritable` is what the updater container said about the project folder in the same check: whether accounts
     * other than its owner can write there. A change is kept at once, as `automaticUpdatesFolderWritable`; left out (the
     * server's own updater, or an older container), what is stored stays.
     *
     * `updaterBehind` is the release the updater container came with when that is older than this app's, or null when it
     * isn't. A change is kept at once too, as `automaticUpdatesUpdaterBehind` with the time the first such check came;
     * left out, what is stored stays.
     */
    async recordCheckIn(gymId: string, folderWritable?: boolean, updaterBehind?: string | null): Promise<void> {
      const now = clock.now();
      const fresh = (settings: unknown) => {
        if (folderWritable !== undefined && folderWritable !== storedFolderWritable(settings)) return false;
        if (updaterBehind !== undefined && updaterBehind !== (storedUpdaterBehind(settings)?.version ?? null)) return false;
        const last = storedCheckIn(settings), age = last === null ? -1 : now.getTime() - Date.parse(last);
        // A time ahead of the clock (the server's was set back) is replaced.
        return age >= 0 && age < checkInIntervalMs;
      };
      if (fresh((await scope(gymId, tx => readGym(tx, gymId, false))).settings)) return;
      await scope(gymId, async (tx) => {
        const row = await readGym(tx, gymId, true);
        if (fresh(row.settings)) return;
        const behind = updaterBehind && { version: updaterBehind, since: storedUpdaterBehind(row.settings)?.since ?? now.toISOString() };
        await tx.update(gyms).set({ settings: { ...row.settings as object, automaticUpdatesCheckedInAt: now.toISOString(),
          ...folderWritable === undefined ? {} : { automaticUpdatesFolderWritable: folderWritable },
          ...updaterBehind === undefined ? {} : { automaticUpdatesUpdaterBehind: behind || null } } }).where(eq(gyms.id, gymId));
      });
    },
    /** The updater container's release while its last check said it is older than the app's, else null. */
    async updaterBehind(gymId: string): Promise<UpdaterBehind | null> {
      return storedUpdaterBehind((await scope(gymId, tx => readGym(tx, gymId, false))).settings);
    },
    /** Whether the updater container last said that accounts other than the project folder's owner can write there. */
    async folderWritable(gymId: string): Promise<boolean> {
      return storedFolderWritable((await scope(gymId, tx => readGym(tx, gymId, false))).settings);
    },
    async get(gymId: string): Promise<AutoUpdateSetting> {
      const row = await scope(gymId, tx => readGym(tx, gymId, false));
      return { ...stored(row.settings), timezone: row.timezone };
    },
    /**
     * A stale revision throws `RevisionConflictError` (409) and changes nothing. An omitted `windowStart` keeps the
     * stored hour; either way the switch's revision moves.
     */
    async update(context: MutationContext, input: UpdateAutoUpdateSettingsRequest): Promise<AutoUpdateSetting> {
      const request = updateAutoUpdateSettingsRequestSchema.parse(input), { enabled, revision } = request;
      return scope(context.gymId, async (tx) => {
        const row = await readGym(tx, context.gymId, true), before = stored(row.settings);
        if (before.revision !== revision) throw new RevisionConflictError();
        const windowStart = request.windowStart ?? before.windowStart;
        const after = { enabled, revision: before.revision + 1, windowStart };
        await tx.update(gyms).set({ settings: { ...row.settings as object, automaticUpdates: after }, updatedAt: clock.now() })
          .where(eq(gyms.id, context.gymId));
        await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
          ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'settings.automatic_updates.updated', targetType: 'gym', targetId: context.gymId,
          before: { enabled: before.enabled, windowStart: before.windowStart }, after: { enabled, windowStart }, occurredAt: clock.now() });
        return { ...after, timezone: row.timezone };
      });
    },
    async request(gymId: string): Promise<AutoUpdateRequestState> {
      return storedRequest((await scope(gymId, tx => readGym(tx, gymId, false))).settings);
    },
    /**
     * The request as the settings page and the Health tile show it: the pending and the last request each name who asked,
     * read inside the gym. A staff member without a profile (the setup owner) is named by their sign-in name or email; a
     * user no longer on this gym's staff (no role here) names no one (null).
     */
    async namedRequest(gymId: string): Promise<NamedAutoUpdateRequestState> {
      return nameRequest(gymId, await service.request(gymId));
    },
    /** Names who asked in a request state the caller already holds (the one a change just saved), as `namedRequest` does. */
    name: nameRequest,
    /**
     * Stores an owner's confirmed "Update now" for `version`, replacing a pending one. The caller has checked that the update
     * check offers that version; this only stores it. A stale request revision throws `RevisionConflictError` (409).
     */
    async requestUpdate(context: MutationContext, input: Omit<RequestAutoUpdateRequest, 'confirmed'>): Promise<AutoUpdateRequestState> {
      const { version, revision } = requestAutoUpdateRequestSchema.parse({ ...input, confirmed: true });
      if (context.actor.kind !== 'user') throw new AppError('forbidden', 'Only an owner can ask for an update');
      const userId = context.actor.userId;
      return saveRequest(context.gymId, revision, (before, now) => {
        const pending = { version, requestedAt: now.toISOString(), requestedBy: userId };
        return { pending, last: before.lastRequest, audit: { actorKind: 'user', actorUserId: userId, action: 'settings.automatic_updates.update_requested',
          before: before.request ? { version: before.request.version } : null, after: { version } } };
      });
    },
    /** Withdraws the pending request, or dismisses one that lapsed. With none stored it changes nothing; a stale revision still throws. */
    async cancelRequest(context: MutationContext, input: CancelAutoUpdateRequest): Promise<AutoUpdateRequestState> {
      const { revision } = cancelAutoUpdateRequestSchema.parse(input);
      return saveRequest(context.gymId, revision, (before) => !before.request ? null : { pending: null, last: before.lastRequest,
        audit: { actorKind: context.actor.kind, ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'settings.automatic_updates.update_request_cancelled', before: { version: before.request.version }, after: null } });
    },
    /**
     * After the updater reports an attempt, made after the request. One that leaves the server at the pending request's
     * version or a newer one ends it as updated, however the server got there: an update to it or past it, or a check or
     * refusal that names a running version at or past it (an owner's update by hand, a restore that brought an old request
     * along, a nightly run that installed a newer patch before Update now's run refused the request as no longer newer).
     * Otherwise one that rolled back from or failed at the requested version finishes it so, and so does a skip of that
     * version by Update now's own run (`updateNow`): the updater refused it (an unlisted version, a rollback floor above
     * the running one) or couldn't start it, and the request ends as failed, with the reason on the tile, instead of
     * being asked again at every check. A nightly run's skip of it (one that changes the database, say) leaves it for
     * Update now. The request is cleared and its result kept as the last request. Anything else (another version, an
     * older report, a replay) leaves it, and the call returns false.
     */
    async finishRequest(gymId: string, attempt: { result: string; fromVersion?: string | null; toVersion: string | null; attemptedAt: string },
      { updateNow = false }: { updateNow?: boolean } = {}): Promise<boolean> {
      // What runs after the attempt: the new version after an update, else the one it started from. A failed rollback
      // may have left nothing running.
      const running = attempt.result === 'updated' ? attempt.toVersion : attempt.result === 'failed' ? null : attempt.fromVersion;
      const outcome = (request: AutoUpdateRequest | null): AutoUpdateRequestResult['result'] | null => {
        if (!request || !(Date.parse(attempt.attemptedAt) >= Date.parse(request.requestedAt))) return null;
        if (atOrPast(running, request.version)) return 'updated';
        if (!attempt.toVersion || request.version !== bareVersion(attempt.toVersion)) return null;
        if (attempt.result === 'skipped') return updateNow ? 'failed' : null;
        return finishingResults.find(one => one === attempt.result) ?? null;
      };
      // Most reports aren't about the request: a read without the row lock answers them.
      if (!outcome((await service.request(gymId)).request)) return false;
      let finished = false;
      await saveRequest(gymId, null, (before) => {
        const result = outcome(before.request);
        if (!result || !before.request) return null;
        finished = true;
        return { pending: null, last: { ...before.request, result, attemptedAt: attempt.attemptedAt },
          audit: { actorKind: 'system', action: 'settings.automatic_updates.update_request_finished',
            before: { version: before.request.version }, after: { version: before.request.version, result } } };
      });
      return finished;
    },
    /**
     * Ends a pending request as updated when the server already runs its version or a newer one (`running`, the app's
     * own version), so the updater isn't asked for it again. Returns whether one ended.
     */
    async settleRequest(gymId: string, running: string): Promise<boolean> {
      return service.finishRequest(gymId, { result: 'up_to_date', fromVersion: running, toVersion: null, attemptedAt: clock.now().toISOString() });
    },
  };
  /**
   * Under the gym row lock: checks the request revision (unless `revision` is null), then writes what `change` returns with
   * the next revision and its audit row, or nothing when it returns null.
   */
  type Audit = { actorKind: 'user' | 'system'; actorUserId?: string; action: string; before: unknown; after: unknown };
  function saveRequest(gymId: string, revision: number | null,
    change: (before: AutoUpdateRequestState, now: Date) => { pending: AutoUpdateRequest | null; last: AutoUpdateRequestResult | null; audit: Audit } | null) {
    return scope(gymId, async (tx): Promise<AutoUpdateRequestState> => {
      const row = await readGym(tx, gymId, true), before = storedRequest(row.settings), now = clock.now();
      if (revision !== null && before.revision !== revision) throw new RevisionConflictError();
      const next = change(before, now);
      if (!next) return before;
      const stored = { revision: before.revision + 1, pending: next.pending, last: next.last };
      await tx.update(gyms).set({ settings: { ...row.settings as object, automaticUpdateRequest: stored }, updatedAt: now })
        .where(eq(gyms.id, gymId));
      await writeAudit(tx, { gymId, ...next.audit, targetType: 'gym', targetId: gymId, occurredAt: now });
      return { revision: stored.revision, request: next.pending, lastRequest: next.last };
    });
  }
  return service;
}
export type AutoUpdateSettings = ReturnType<typeof createAutoUpdateSettings>;
