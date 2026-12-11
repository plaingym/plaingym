// SPDX-License-Identifier: AGPL-3.0-only
import { runningVersion } from './version.js';
import type { Clock, Translator } from '@plaingym/shared';
import messages from '../../../../../locales/en/health/updates.json' with { type: 'json' };
import type { AutoUpdateOffer, UpdateAvailableHealthDetails, UpdateChannel, Updater } from '@plaingym/shared/contracts';
import { requestAutoUpdateState, autoUpdateMessage, patchHoldReason, type AutoUpdateState } from './auto-update.js';
import { healthProvider } from './status.js';
import { logInfo, logWarn } from '../../core/log.js';
import { createContextTranslator } from '../../core/language.js';
import type { StaffProviderContext } from '../../core/interfaces/extensions.js';

const translate = createContextTranslator({ 'health/updates': messages });
const message = (key: string, values?: Parameters<Translator>[1]) => translate('health/updates:' + key, values);

/** The repository whose releases are read unless `RELEASE_REPOSITORY`, the one the updater follows, names another. */
export const defaultRepository = 'plaingym/plaingym';
/** The shape the updater accepts for `RELEASE_REPOSITORY`: `owner/name`. */
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The public releases list of a repository; no token is sent, so GitHub's anonymous limit applies (one request a day is far below it). */
export const releasesApiUrlFor = (repository: string) => `https://api.github.com/repos/${repository}/releases/latest`;
export const releasesApiUrl = releasesApiUrlFor(defaultRepository);
/** The newest hundred releases, nightly prereleases among them, which the nightly channel reads instead of the latest release. */
export const releaseListApiUrlFor = (repository: string) => `https://api.github.com/repos/${repository}/releases?per_page=100`;
const releasePageOrigin = 'https://github.com/';
const day = 24 * 60 * 60 * 1000, hour = 60 * 60 * 1000;
const maxBodyBytes = 256 * 1024;
/** A list of a hundred releases with their notes, as the host's updater also allows for one page. */
const maxListBytes = 5_000_000;

/**
 * The install's update channel (`UPDATE_CHANNEL`, which Compose passes from `.env`): `nightly` also offers nightly
 * prereleases. Anything else checks stable releases, as before the setting; the host's updater refuses a value it doesn't know.
 */
export function updateChannel(env: NodeJS.ProcessEnv): UpdateChannel {
  return (env.UPDATE_CHANNEL ?? '').trim() === 'nightly' ? 'nightly' : 'stable';
}

/** The repository named by `RELEASE_REPOSITORY` (unset or empty means the default), or null when it isn't `owner/name`. */
export function releaseRepository(env: NodeJS.ProcessEnv): string | null {
  const value = (env.RELEASE_REPOSITORY ?? '').trim() || defaultRepository;
  return repositoryPattern.test(value) && value.split('/').every(part => !/^\.+$/.test(part)) ? value : null;
}

/** A release, or with `nightly` set the nightly prerelease `X.Y.0-nightly.N` of the next minor release. */
export interface Semver { major: number; minor: number; patch: number; nightly?: number }
/**
 * A release `X.Y.Z` or a nightly prerelease `X.Y.0-nightly.N` (each with an optional leading `v`); other pre-release and
 * build suffixes do not count.
 */
export function parseVersion(value: string): Semver | null {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.([1-9]\d*))?$/.exec(value.trim());
  if (!match) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number) as [number, number, number];
  const nightly = match[4] === undefined ? undefined : Number(match[4]);
  if (![major, minor, patch, nightly ?? 0].every(Number.isSafeInteger) || (nightly !== undefined && patch !== 0)) return null;
  return nightly === undefined ? { major, minor, patch } : { major, minor, patch, nightly };
}
/** The host's updater's order: a nightly of `X.Y` sorts above every `X.(Y-1).Z` release and below `X.Y.0`. */
export function compareVersions(a: Semver, b: Semver): number {
  const release = (version: Semver) => version.nightly === undefined ? 1 : 0;
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || release(a) - release(b) || (a.nightly ?? 0) - (b.nightly ?? 0);
}
/** The version without its `v`, as the update details give it. */
export const formatVersion = (version: Semver) =>
  `${version.major}.${version.minor}.${version.patch}${version.nightly === undefined ? '' : `-nightly.${version.nightly}`}`;
/** A development build is versioned `0.0.0`; it is not a release and has nothing to compare with. */
const isDevelopmentBuild = (version: Semver) => version.major === 0 && version.minor === 0 && version.patch === 0 && version.nightly === undefined;
/** A newer minor or major waits for the owner; a newer patch applies by itself unless the nightly updater is held back. */
export function updateKind(current: Semver, latest: Semver): 'none' | 'patch' | 'minor' | 'major' {
  if (compareVersions(latest, current) <= 0) return 'none';
  return latest.major > current.major ? 'major' : latest.minor > current.minor ? 'minor' : 'patch';
}

/**
 * The newest release the channel offers. On the nightly channel, `newerMajor` is the newest release of a higher major than
 * the running one, which waits for the owner's update.
 */
export interface LatestRelease { version: string; url: string; checkedAt: Date; newerMajor?: { version: string; url: string } }
export interface ReleaseCheck {
  /**
   * The newest release this install has seen, or null while none has been read. Never throws and never waits for the
   * network: a read that finds nothing cached starts the request in the background and answers null.
   */
  latest(now: Date): Promise<LatestRelease | null>;
  /** When the last request failed, if it did and no request has succeeded since; null while the first one is still running. */
  failedAt?(): Date | null;
  /**
   * What the last failed request was: `not_found` for GitHub's 404 (the repository has no stable release yet), `failed` for
   * anything else. Null while none has failed since the last success, or none has finished.
   */
  failure?(): 'not_found' | 'failed' | null;
}
export interface ReleaseCheckOptions {
  fetch?: typeof fetch;
  /** The repository whose releases are read, as `owner/name`. */
  repository?: string;
  /**
   * `stable` (the default) reads the latest release. `nightly` reads the newest hundred and offers the newest release or
   * nightly prerelease of `major`, the running version's, and the newest release of a higher major beside it.
   */
  channel?: UpdateChannel;
  major?: number;
  url?: string;
  /** How long a good answer is kept before the next request. */
  ttlMs?: number;
  /** How long to wait after a failed request. A failure keeps serving the last good answer. */
  retryMs?: number;
  timeoutMs?: number;
}
/** Thrown inside the release check for an answer that came back but can't be used; `status` is the HTTP status of a non-OK one. */
class Rejected extends Error {
  constructor(readonly reason: 'http' | 'unusable', readonly status: number | null = null) { super(reason); }
}
/** The whole body as text, refusing an answer over `limit` bytes: by its declared length, or as soon as the stream passes it. */
async function readLimited(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) { await response.body?.cancel().catch(() => undefined); throw new Rejected('unusable'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Rejected('unusable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => undefined); throw new Rejected('unusable'); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
/**
 * Reads the newest published release at most once a day. A failed or malformed answer (offline, rate limited, GitHub down)
 * keeps the last good one and retries after an hour, so the admin never waits on, or breaks from, the network: a request
 * returns what is cached at once (nothing, the first time) and refreshes in the background.
 */
export function createReleaseCheck(options: ReleaseCheckOptions = {}): ReleaseCheck {
  const fetcher = options.fetch ?? fetch, repository = options.repository ?? defaultRepository, nightly = options.channel === 'nightly';
  const url = options.url ?? (nightly ? releaseListApiUrlFor(repository) : releasesApiUrlFor(repository));
  const ttl = options.ttlMs ?? day, retry = options.retryMs ?? hour, timeout = options.timeoutMs ?? 5000;
  // The release page must sit under the repository that was asked, so an answer can't point the link elsewhere.
  const pagePrefix = `/${repository}/releases/`.toLowerCase();
  let known: LatestRelease | null = null, failedAt: Date | null = null, failure: 'not_found' | 'failed' | null = null;
  let nextAt = 0, pending: Promise<void> | null = null;
  /**
   * A published release the channel may offer, or null: never a draft, a release GitHub doesn't mark prerelease, and on the
   * nightly channel also a nightly prerelease it does.
   */
  function offered(release: unknown): { version: Semver; url: string } | null {
    if (!release || typeof release !== 'object') return null;
    const { tag_name: tag, html_url: html, draft, prerelease } = release as Record<string, unknown>;
    if (typeof tag !== 'string' || typeof html !== 'string' || draft === true) return null;
    const version = parseVersion(tag);
    if (!version || (version.nightly !== undefined) !== (prerelease === true) || (version.nightly !== undefined && !nightly)) return null;
    let page: URL;
    try { page = new URL(html); } catch { return null; }
    return page.origin + '/' === releasePageOrigin && page.pathname.toLowerCase().startsWith(pagePrefix) ? { version, url: page.href } : null;
  }
  /**
   * The newest the channel may offer of the running major, with the newest release (never a nightly) of a higher major, or
   * what a release list with neither means. With only a higher major's release, that release is the answer too.
   */
  function newestOfMajor(body: unknown): { version: Semver; url: string; newerMajor?: { version: Semver; url: string } } {
    if (!Array.isArray(body)) throw new Rejected('unusable');
    type Choice = { version: Semver; url: string };
    let newest: Choice | null = null, newerMajor: Choice | null = null;
    const newer = (choice: Choice, than: Choice | null) => !than || compareVersions(choice.version, than.version) > 0;
    for (const release of body) {
      const choice = offered(release);
      if (!choice || options.major === undefined) continue;
      if (choice.version.major === options.major && newer(choice, newest)) newest = choice;
      else if (choice.version.major > options.major && choice.version.nightly === undefined && newer(choice, newerMajor)) newerMajor = choice;
    }
    // As GitHub's 404 for a repository with no stable release: nothing to compare with yet.
    if (!newest && !newerMajor) throw new Rejected('http', 404);
    return newerMajor ? { ...newest ?? newerMajor, newerMajor } : newest!;
  }
  async function refresh(now: Date) {
    try {
      const response = await fetcher(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'plaingym-update-check' },
        redirect: 'error', signal: AbortSignal.timeout(timeout) });
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Rejected('http', response.status); }
      // Reading the body stays outside the parse guard: a timeout or dropped connection mid-body is a network failure.
      const text = await readLimited(response, nightly ? maxListBytes : maxBodyBytes);
      let body: unknown;
      try { body = JSON.parse(text); } catch { throw new Rejected('unusable'); }
      const chosen: ReturnType<typeof newestOfMajor> | null = nightly ? newestOfMajor(body) : offered(body);
      if (!chosen) throw new Rejected('unusable');
      known = { version: formatVersion(chosen.version), url: chosen.url, checkedAt: now,
        ...chosen.newerMajor ? { newerMajor: { version: formatVersion(chosen.newerMajor.version), url: chosen.newerMajor.url } } : {} };
      failedAt = null;
      failure = null;
      nextAt = now.getTime() + ttl;
    } catch (error) {
      const status = error instanceof Rejected ? error.status : null;
      const wasNotFound = failure === 'not_found';
      failedAt = now;
      // GitHub answers 404 for a repository with no stable release (or none at all); that is not a read failure.
      failure = status === 404 ? 'not_found' : 'failed';
      nextAt = now.getTime() + retry;
      // Status and class only: no URL, body or error message.
      const fields = { status, reason: error instanceof Rejected ? error.reason : 'network' };
      if (failure === 'not_found') {
        if (!wasNotFound) logInfo('health.release_check_failed', fields);
      } else {
        logWarn('health.release_check_failed', fields);
      }
    }
  }
  return {
    async latest(now) {
      if (now.getTime() >= nextAt) pending ??= refresh(now).finally(() => { pending = null; });
      return known;
    },
    failedAt: () => failedAt,
    failure: () => failure,
  };
}
const shared = new Map<string, ReleaseCheck>();
/**
 * One check per repository (and on the nightly channel, per major) per process, so the health page, the banner route and the
 * tile share a single daily request.
 */
export function sharedReleaseCheck(repository = defaultRepository, channel: UpdateChannel = 'stable', major?: number): ReleaseCheck {
  const key = channel === 'nightly' ? `${repository} nightly ${major}` : repository;
  let check = shared.get(key);
  if (!check) shared.set(key, check = createReleaseCheck(channel === 'nightly' ? { repository, channel, ...major === undefined ? {} : { major } } : { repository }));
  return check;
}

export interface UpdateProviderOptions {
  state?: (context: StaffProviderContext) => Promise<AutoUpdateState>;
  env?: NodeJS.ProcessEnv;
  check?: ReleaseCheck;
  /** The gym's automatic-update switch and last attempt; by default read from the database. */
  automatic?: (gymId: string, clock: Clock) => Promise<AutoUpdateState>;
}
/**
 * Update checks run only on a self-hosted install, and `UPDATE_CHECK=off` turns them off for an air-gapped one. Only unset,
 * empty, `on`, `true` or `1` leave it on: a value the app doesn't know (a typo, `no`) never calls out.
 */
export function updateCheckEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.TENANCY !== 'multi' && ['', 'on', 'true', '1'].includes((env.UPDATE_CHECK ?? '').trim().toLowerCase());
}
/**
 * What installs this server's updates (`UPDATER`): `sidecar`, the updater container, only for exactly that value; anything
 * else, unset included, is the server's own `update.sh` (`host`).
 */
export function updaterMode(env: NodeJS.ProcessEnv): Updater {
  return (env.UPDATER ?? '').trim() === 'sidecar' ? 'sidecar' : 'host';
}
/**
 * The newer release the update check offers this install, which "Update now" may ask the updater for, or null: nothing
 * newer, the check off or not answered yet (a read never waits on the network), an unusable `RELEASE_REPOSITORY`, a
 * development build, or a nightly on the stable channel. On the nightly channel a newer major release is offered over the
 * running major's newest, as the update banner names it.
 */
export async function offeredUpdate(env: NodeJS.ProcessEnv, now: Date, check?: ReleaseCheck): Promise<AutoUpdateOffer | null> {
  if (!updateCheckEnabled(env)) return null;
  const channel = updateChannel(env), current = parseVersion(runningVersion(env).version.trim()), repository = releaseRepository(env);
  if (!current || isDevelopmentBuild(current) || (current.nightly !== undefined && channel !== 'nightly') || !repository) return null;
  const latest = await (check ?? sharedReleaseCheck(repository, channel, current.major)).latest(now);
  const chosen = latest?.newerMajor ?? latest, version = chosen ? parseVersion(chosen.version) : null;
  return chosen && version && compareVersions(version, current) > 0 ? { version: formatVersion(version), releaseUrl: chosen.url } : null;
}
export function createUpdateAvailableProvider(options: UpdateProviderOptions = {}) {
  const env = options.env ?? process.env;
  return healthProvider('update_available', async (context) => {
    const now = context.clock.now();
    const empty = (status: 'not_configured' | 'unavailable', key: string, at: string | null = null) =>
      ({ id: 'update_available' as const, status, checkedAt: at, details: null, message: message(key) });
    if (!updateCheckEnabled(env)) return empty('not_configured', 'off');
    const channel = updateChannel(env), nightly = channel === 'nightly';
    const running = runningVersion(env).version.trim(), current = parseVersion(running);
    // Only the nightly channel runs (and so compares) a nightly prerelease.
    if (!current || isDevelopmentBuild(current) || (current.nightly !== undefined && !nightly)) return empty('not_configured', 'notRelease');
    const repository = releaseRepository(env);
    if (!repository) return { id: 'update_available' as const, status: 'warning' as const, checkedAt: now.toISOString(),
      message: autoUpdateMessage('hold.badRepository'), details: { currentVersion: formatVersion(current), latestVersion: 'unknown', available: true, releaseUrl: null, channel } };
    const check = options.check ?? sharedReleaseCheck(repository, channel, current.major);
    let latest = await check.latest(now);
    if (!latest) {
      // Both answers are `unavailable`. Only the first request still running has no check time, which is what the banner waits on:
      // after a failure the check retries by itself each hour, and nothing needs asking sooner.
      const failedAt = check.failedAt?.() ?? null;
      if (!failedAt) return empty('unavailable', 'unreachable');
      const notFoundKey = nightly ? 'nightly.noRelease' : repository.toLowerCase() !== defaultRepository ? 'noReleaseCustom' : 'noRelease';
      return empty('unavailable', check.failure?.() === 'not_found' ? notFoundKey : 'unreadable', failedAt.toISOString());
    }
    const state = await (options.state ? options.state(context) : options.automatic ? options.automatic(context.gymId, context.clock) : requestAutoUpdateState(context)).catch(() => null);
    const target = state?.attempt?.toVersion ? parseVersion(state.attempt.toVersion) : null;
    if (target && (nightly || target.nightly === undefined) && compareVersions(target, parseVersion(latest.version)!) > 0) {
      const version = formatVersion(target);
      latest = { ...latest, version, url: `https://github.com/${repository}/releases/tag/v${version}` };
    }
    const newest = parseVersion(latest.version)!, kind = updateKind(current, newest), ahead = compareVersions(current, newest) > 0;
    // A newer patch installs itself, unless the owner turned that off or the nightly updater isn't getting it done. On the
    // nightly channel that updater takes any newer version of the major, unless it changes the database, so a newer minor
    // there still names what holds it back. A newer minor may need the owner's update.sh (always on the stable channel; on
    // the nightly channel when it changes the database), so the tile asks for attention. A newer major always waits for
    // the owner. For a newer patch, not knowing (the database didn't answer) keeps the quiet answer.
    const manual = kind === 'minor' || kind === 'major', automatic = nightly ? kind === 'patch' || kind === 'minor' : kind === 'patch';
    const isOlder = (version: string) => { const target = parseVersion(version); return target !== null && compareVersions(target, newest) < 0; };
    const held = automatic && state ? patchHoldReason(state, now, isOlder) : null;
    // On the nightly channel a newer major waits for the owner, as on the stable channel. What holds back the running
    // major's automatic update is said first; the newer major follows once nothing is held.
    if (nightly && latest.newerMajor && held === null) {
      const values = { current: formatVersion(current), latest: latest.newerMajor.version };
      return { id: 'update_available' as const, checkedAt: latest.checkedAt.toISOString(), status: 'warning' as const, message: message('available', values),
        details: { currentVersion: values.current, latestVersion: values.latest, available: true, releaseUrl: latest.newerMajor.url, channel } };
    }
    const details: UpdateAvailableHealthDetails = { currentVersion: formatVersion(current),
      latestVersion: latest.version, available: manual || held !== null, releaseUrl: latest.url, channel };
    const values = { current: details.currentVersion, latest: latest.version, why: held ?? '' };
    const key = nightly ? (held !== null ? 'nightly.held' : kind === 'major' ? 'available' : kind === 'minor' ? 'nightly.minor'
      : 'nightly.' + (automatic ? 'update' : ahead ? 'ahead' : 'current'))
      : held !== null ? 'patchHeld' : details.available ? 'available' : kind === 'patch' ? 'patch' : ahead ? 'ahead' : 'current';
    return { id: 'update_available' as const, checkedAt: latest.checkedAt.toISOString(), details,
      status: details.available ? 'warning' as const : 'healthy' as const, message: message(key, values) };
  });
}
