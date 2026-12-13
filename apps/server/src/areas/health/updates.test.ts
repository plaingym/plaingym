// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { AppError, errorResponse, staffRoles } from '@plaingym/shared';
import { healthTileSchema, updateAvailableResponseSchema } from '@plaingym/shared/contracts';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { setLogSink } from '../../core/log.js';
import { authorize } from '../staff/auth.permissions.js';
import {
  compareVersions, createReleaseCheck, createUpdateAvailableProvider, formatVersion, parseVersion, releaseListApiUrlFor, releaseRepository, releasesApiUrl,
  releasesApiUrlFor, offeredUpdate, updateChannel, updateKind, updaterMode, type ReleaseCheck,
} from './updates.js';
import { configureUpdateRoutes, createUpdateRoutes } from './updates.routes.js';
import { staleAfterHours, type AutoUpdateAttempt, type AutoUpdateState } from './auto-update.js';

const clock = new TestClock('2026-11-03T12:00:00Z');
const hour = 3_600_000, day = 24 * hour;
const gymA = '019a0000-0000-7000-8000-00000000000a', gymB = '019a0000-0000-7000-8000-00000000000b';
const release = (tag: string, extra: object = {}) => ({ tag_name: tag, html_url: `https://github.com/plaingym/plaingym/releases/tag/${tag}`, ...extra });
const answer = (body: unknown, status = 200) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

describe('versions', () => {
  it('reads plain releases only', () => {
    expect(parseVersion('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseVersion('1.10.0')).toEqual({ major: 1, minor: 10, patch: 0 });
    for (const bad of ['1.2', 'v1.2.3-rc.1', '1.2.3+build', '01.2.3', 'latest', '', 'sha256:abc']) expect(parseVersion(bad), bad).toBeNull();
  });
  it('orders numerically and classifies the step', () => {
    const v = (s: string) => parseVersion(s)!;
    expect(compareVersions(v('1.10.0'), v('1.9.9'))).toBeGreaterThan(0);
    expect(updateKind(v('1.2.3'), v('1.2.3'))).toBe('none');
    expect(updateKind(v('1.2.3'), v('1.2.2'))).toBe('none');
    expect(updateKind(v('1.2.3'), v('1.2.4'))).toBe('patch');
    expect(updateKind(v('1.2.3'), v('1.3.0'))).toBe('minor');
    expect(updateKind(v('1.2.3'), v('2.0.0'))).toBe('major');
    expect(updateKind(v('1.9.0'), v('1.10.0'))).toBe('minor');
  });
  it('reads nightly prereleases of the next minor and orders them as the updater does', () => {
    expect(parseVersion('v1.1.0-nightly.10')).toEqual({ major: 1, minor: 1, patch: 0, nightly: 10 });
    for (const bad of ['v1.1.1-nightly.1', 'v1.1.0-nightly.0', 'v1.1.0-nightly.01', 'v1.1.0-nightly.1+0.gabc1234', 'v1.1.0-beta.1']) expect(parseVersion(bad), bad).toBeNull();
    const ordered = ['v1.0.9', 'v1.1.0-nightly.1', 'v1.1.0-nightly.10', 'v1.1.0'].map(value => parseVersion(value)!);
    for (let index = 1; index < ordered.length; index++) {
      expect(compareVersions(ordered[index - 1]!, ordered[index]!)).toBeLessThan(0);
      expect(compareVersions(ordered[index]!, ordered[index - 1]!)).toBeGreaterThan(0);
    }
    expect(compareVersions(parseVersion('1.1.0-nightly.2')!, parseVersion('v1.1.0-nightly.2')!)).toBe(0);
    expect(formatVersion(parseVersion('v1.2.0-nightly.3')!)).toBe('1.2.0-nightly.3');
  });
  it('follows stable releases unless UPDATE_CHANNEL is nightly', () => {
    expect(updateChannel({})).toBe('stable');
    expect(updateChannel({ UPDATE_CHANNEL: ' nightly ' })).toBe('nightly');
    for (const value of ['', 'stable', 'weekly', 'Nightly']) expect(updateChannel({ UPDATE_CHANNEL: value }), value).toBe('stable');
  });
});

/** The URL of a fetcher's first call. */
const firstUrl = (fetcher: { mock: { calls: unknown[][] } }) => fetcher.mock.calls[0]?.[0];
/** Lets a background request finish; a read never waits for it. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
/** The first read answers null at once and starts the request; this reads again once it has landed. */
async function settled(check: ReleaseCheck, at: Date) {
  await check.latest(at);
  await flush();
  return check.latest(at);
}

describe('release check', () => {
  it('answers null at once while the first request is still running, without asking again', async () => {
    const fetcher = vi.fn(() => new Promise<Response>(() => undefined));
    const check = createReleaseCheck({ fetch: fetcher });
    expect(await check.latest(clock.now())).toBeNull();
    expect(await check.latest(clock.now())).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('reports when its last request failed, until one succeeds, and not while the first is still running', async () => {
    let online = false;
    const check = createReleaseCheck({ fetch: async () => { if (!online) throw new TypeError('fetch failed'); return new Response(JSON.stringify(release('v1.3.0'))); } });
    expect(check.failedAt?.()).toBeNull();
    await settled(check, clock.now());
    expect(check.failedAt?.()).toEqual(clock.now());
    online = true;
    expect((await settled(check, new Date(clock.now().getTime() + hour)))?.version).toBe('1.3.0');
    expect(check.failedAt?.()).toBeNull();
    const hanging = createReleaseCheck({ fetch: () => new Promise<Response>(() => undefined) });
    await hanging.latest(clock.now());
    expect(hanging.failedAt?.()).toBeNull();
  });
  it('asks the public releases list without credentials, then serves the answer for a day', async () => {
    const fetcher = vi.fn(answer(release('v1.3.0')));
    const check = createReleaseCheck({ fetch: fetcher });
    expect(await check.latest(clock.now())).toBeNull();
    const first = await settled(check, clock.now());
    expect(first).toMatchObject({ version: '1.3.0', url: 'https://github.com/plaingym/plaingym/releases/tag/v1.3.0' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(releasesApiUrl);
    expect(JSON.stringify(init.headers).toLowerCase()).not.toContain('authorization');
    await check.latest(new Date(clock.now().getTime() + day - 1));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await check.latest(new Date(clock.now().getTime() + day));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('is offline-tolerant: no answer yet is null, a failure keeps the last good answer and retries within the hour', async () => {
    let online = false;
    const fetcher = vi.fn(async () => { if (!online) throw new TypeError('fetch failed'); return new Response(JSON.stringify(release('v1.3.0'))); });
    const check = createReleaseCheck({ fetch: fetcher });
    expect(await settled(check, clock.now())).toBeNull();
    await check.latest(new Date(clock.now().getTime() + hour - 1));
    expect(fetcher).toHaveBeenCalledTimes(1);
    online = true;
    const later = new Date(clock.now().getTime() + hour);
    expect((await settled(check, later))?.version).toBe('1.3.0');
    online = false;
    // The day passes, GitHub is down: the cached answer still comes back at once.
    const tomorrow = new Date(later.getTime() + day);
    expect((await check.latest(tomorrow))?.version).toBe('1.3.0');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await flush();
    expect((await check.latest(new Date(tomorrow.getTime() + hour - 1)))?.version).toBe('1.3.0');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('shares one request between concurrent callers', async () => {
    const fetcher = vi.fn(answer(release('v1.3.0')));
    const check = createReleaseCheck({ fetch: fetcher });
    await Promise.all([check.latest(clock.now()), check.latest(clock.now()), check.latest(clock.now())]);
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['rate limited', answer({ message: 'rate limit' }, 403)],
    ['not JSON', answer('<html>')],
    ['a draft', answer(release('v9.0.0', { draft: true }))],
    ['a pre-release', answer(release('v9.0.0', { prerelease: true }))],
    ['a non-release tag', answer(release('nightly'))],
    ['a release page on another host', answer({ tag_name: 'v9.0.0', html_url: 'https://evil.example/releases/v9.0.0' })],
    ['a script link', answer({ tag_name: 'v9.0.0', html_url: 'javascript:alert(1)' })],
    ['an oversized answer', answer('x'.repeat(300_000))],
    ['a release page of another repository', answer(release('v9.0.0', { html_url: 'https://github.com/other/repo/releases/tag/v9.0.0' }))],
  ])('ignores %s', async (_name, fetcher) => {
    expect(await settled(createReleaseCheck({ fetch: fetcher }), clock.now())).toBeNull();
  });
  it('releases the body of a refused answer', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new TextEncoder().encode('{}')); },
      cancel() { cancelled = true; } }, { highWaterMark: 0 });
    expect(await settled(createReleaseCheck({ fetch: async () => new Response(body, { status: 503 }) }), clock.now())).toBeNull();
    expect(cancelled).toBe(true);
  });
  it('refuses a declared length over the limit without reading the body', async () => {
    let pulled = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new TextEncoder().encode('{}')); controller.close(); },
      cancel() { cancelled = true; } }, { highWaterMark: 0 });
    const fetcher = vi.fn(async () => new Response(body, { headers: { 'content-length': String(300_000) } }));
    expect(await settled(createReleaseCheck({ fetch: fetcher }), clock.now())).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
  });
  it('stops reading a stream that passes the limit, counting bytes', async () => {
    let pulled = 0, cancelled = false;
    // No length is declared and the stream never ends; two 200 KiB chunks pass 256 KiB.
    const body = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(200 * 1024).fill(32)); },
      cancel() { cancelled = true; } }, { highWaterMark: 0 });
    expect(await settled(createReleaseCheck({ fetch: async () => new Response(body) }), clock.now())).toBeNull();
    expect(pulled).toBe(2);
    expect(cancelled).toBe(true);
  });
  it('counts bytes, not characters: a multi-byte answer over the limit is refused', async () => {
    // 100,000 characters of 3 bytes each: under the limit as text, over it as bytes.
    expect(await settled(createReleaseCheck({ fetch: answer('€'.repeat(100_000)) }), clock.now())).toBeNull();
  });
  it('reads the repository it is given and only accepts a release page under it', async () => {
    const page = (repository: string) => release('v1.3.0', { html_url: `https://github.com/${repository}/releases/tag/v1.3.0` });
    const fetcher = vi.fn(answer(page('Example/App')));
    const check = createReleaseCheck({ fetch: fetcher, repository: 'example/app' });
    expect(await settled(check, clock.now())).toMatchObject({ version: '1.3.0', url: 'https://github.com/Example/App/releases/tag/v1.3.0' });
    expect(firstUrl(fetcher)).toBe(releasesApiUrlFor('example/app'));
    expect(releasesApiUrlFor('example/app')).toBe('https://api.github.com/repos/example/app/releases/latest');
    expect(await settled(createReleaseCheck({ fetch: answer(page('plaingym/plaingym')), repository: 'example/app' }), clock.now())).toBeNull();
  });
});

const check = (version: string): ReleaseCheck => ({ latest: async (now) => ({ version, url: `https://github.com/plaingym/plaingym/releases/tag/v${version}`, checkedAt: now }) });
const context = { gymId: gymA, roles: ['owner'] as ['owner'], clock };
const attempt = (fields: Partial<AutoUpdateAttempt>): AutoUpdateAttempt =>
  ({ attemptedAt: new Date(clock.now().getTime() - 10 * hour).toISOString(), result: 'up_to_date', reason: null, fromVersion: 'v1.2.0', toVersion: null, ...fields });
const nightly = (over: Partial<AutoUpdateState> = {}): AutoUpdateState => ({ enabled: true, attempt: attempt({}), ...over });
async function probe(env: NodeJS.ProcessEnv, release: ReleaseCheck = check('1.3.0'), state: AutoUpdateState | Error = nightly()) {
  const automatic = vi.fn(async () => { if (state instanceof Error) throw state; return state; });
  return { tile: healthTileSchema.parse(await createUpdateAvailableProvider({ env: { APP_VERSION: '1.2.0', ...env }, check: release, automatic }).read(context)), automatic };
}
const tile = async (...args: Parameters<typeof probe>) => (await probe(...args)).tile;
describe('the nightly channel', () => {
  // GitHub's list, newest first: a draft, a nightly of another major, and tags whose prerelease flag doesn't fit them.
  const list = [release('v2.0.0-nightly.1', { prerelease: true }), release('v1.2.0-nightly.4', { prerelease: true, draft: true }),
    release('v1.2.0-nightly.9'), release('v1.2.0-nightly.3', { prerelease: true, draft: false }), release('v1.1.1', { prerelease: true }),
    release('v1.1.0', { prerelease: false }), release('v1.0.4')];
  /** Answers the latest release and the release list from their own URLs. */
  const github = () => vi.fn(async (url: string | URL | Request) =>
    new Response(JSON.stringify(String(url) === releaseListApiUrlFor('plaingym/plaingym') ? list : release('v1.1.0'))));
  const nightlyEnv = { UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.1.0' };
  it('offers the newest release or nightly prerelease of the running major from the release list', async () => {
    const fetcher = github();
    const check = createReleaseCheck({ fetch: fetcher, channel: 'nightly', major: 1 });
    expect(await settled(check, clock.now())).toMatchObject({ version: '1.2.0-nightly.3', url: 'https://github.com/plaingym/plaingym/releases/tag/v1.2.0-nightly.3' });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(['https://api.github.com/repos/plaingym/plaingym/releases?per_page=100']);
    // A release newer than every nightly of its minor wins over them.
    const released = createReleaseCheck({ fetch: answer([...list, release('v1.2.0')]), channel: 'nightly', major: 1 });
    expect(await settled(released, clock.now())).toMatchObject({ version: '1.2.0' });
  });
  it('offers v1.2.0-nightly.3 to an install on v1.1.0 as a newer minor, which installs by itself only without a database change', async () => {
    const offered = createReleaseCheck({ fetch: github(), channel: 'nightly', major: 1 });
    await settled(offered, clock.now());
    // Its migrations match: the night's update takes it, and the tile says so, while asking for attention as the other tile does.
    expect(await tile(nightlyEnv, offered)).toMatchObject({ status: 'warning',
      details: { currentVersion: '1.1.0', latestVersion: '1.2.0-nightly.3', available: true, channel: 'nightly',
        releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.2.0-nightly.3' },
      message: 'Version 1.2.0-nightly.3 is a newer minor version; this install runs 1.1.0. The nightly update installs it only if it doesn\'t change the database. '
        + 'If it does, install it by hand on the server with update.sh and the v1.2.0-nightly.3 image, as the updating guide describes.' });
    // The updater recorded that it changes the database: the tile says that is why it waits.
    const changed = nightly({ attempt: attempt({ result: 'skipped', reason: 'migrations_changed', fromVersion: 'v1.1.0', toVersion: 'v1.2.0-nightly.3' }) });
    const held = await tile(nightlyEnv, offered, changed);
    expect(held).toMatchObject({ status: 'warning', details: { available: true, channel: 'nightly' } });
    expect(held.message).toContain('It changes the database, so it doesn\'t install by itself');
    // What holds back the nightly update keeps its reason for a newer minor too.
    for (const [state, reason] of [[nightly({ enabled: false }), 'turn them on in Settings → Updates'],
      [nightly({ attempt: attempt({ result: 'rolled_back', reason: 'health_check_failed', fromVersion: 'v1.1.0', toVersion: 'v1.2.0-nightly.3' }) }), 'has not installed by itself']] as const) {
      const result = await tile(nightlyEnv, offered, state);
      expect(result).toMatchObject({ status: 'warning', details: { available: true } });
      expect(result.message).toContain(reason);
      expect(result.message).not.toContain('is a newer minor version');
    }
    expect(await tile({ ...nightlyEnv, APP_VERSION: '1.2.0-nightly.3' }, offered)).toMatchObject({ status: 'healthy',
      details: { currentVersion: '1.2.0-nightly.3', available: false }, message: expect.stringContaining('the newest nightly prerelease or release') });
  });
  it('offers v1.3.0 to an install on v1.2.0-nightly.9 as a newer minor, and says it changes the database once a nightly of 1.3 was held for that', async () => {
    const on = { UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.2.0-nightly.9' };
    const offered = createReleaseCheck({ fetch: answer([release('v1.3.0'), release('v1.3.0-nightly.4', { prerelease: true }),
      release('v1.2.0-nightly.9', { prerelease: true })]), channel: 'nightly', major: 1 });
    expect(await settled(offered, clock.now())).toMatchObject({ version: '1.3.0' });
    const unheld = await tile(on, offered, nightly());
    expect(unheld).toMatchObject({ status: 'warning', details: { currentVersion: '1.2.0-nightly.9', latestVersion: '1.3.0', available: true, channel: 'nightly',
      releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.3.0' } });
    expect(unheld.message).toContain('Version 1.3.0 is a newer minor version; this install runs 1.2.0-nightly.9. The nightly update installs it only if it doesn\'t change the database.');
    expect(unheld.message).toContain('update.sh and the v1.3.0 image');
    expect(unheld.message).not.toContain('installs automatically');
    const changed = nightly({ attempt: attempt({ result: 'skipped', reason: 'migrations_changed', fromVersion: 'v1.2.0-nightly.9', toVersion: 'v1.3.0-nightly.4' }) });
    const held = await tile(on, offered, changed);
    expect(held).toMatchObject({ status: 'warning', details: { currentVersion: '1.2.0-nightly.9', latestVersion: '1.3.0', available: true, channel: 'nightly' } });
    expect(held.message).toContain('It changes the database, so it doesn\'t install by itself');
    // Same-minor newer nightly keeps the migrations_changed hold while fromVersion is the running version, and drops it once the server moved on.
    const sameMinor = createReleaseCheck({ fetch: answer([release('v1.2.0-nightly.4', { prerelease: true }), release('v1.2.0-nightly.2', { prerelease: true })]), channel: 'nightly', major: 1 });
    await settled(sameMinor, clock.now());
    const heldSameMinor = nightly({ attempt: attempt({ result: 'skipped', reason: 'migrations_changed', fromVersion: 'v1.2.0-nightly.2', toVersion: 'v1.2.0-nightly.3' }) });
    const kept = await tile({ UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.2.0-nightly.2' }, sameMinor, heldSameMinor);
    expect(kept).toMatchObject({ status: 'warning', details: { latestVersion: '1.2.0-nightly.4', available: true } });
    expect(kept.message).toContain('It changes the database, so it doesn\'t install by itself');
    const movedOn = await tile({ UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.2.0-nightly.3' }, sameMinor, heldSameMinor);
    expect(movedOn).toMatchObject({ status: 'healthy', details: { latestVersion: '1.2.0-nightly.4', available: false } });
    // The release of the running minor is still taken by itself, unless it changes the database.
    const release120 = createReleaseCheck({ fetch: answer([release('v1.2.0'), release('v1.2.0-nightly.9', { prerelease: true })]), channel: 'nightly', major: 1 });
    await settled(release120, clock.now());
    expect(await tile(on, release120)).toMatchObject({ status: 'healthy', details: { latestVersion: '1.2.0', available: false },
      message: 'Version 1.2.0 is newer. It installs automatically unless it changes the database; this install runs 1.2.0-nightly.9.' });
  });
  it('on the stable channel offers nothing beyond v1.1.0 and never reads the release list', async () => {
    const fetcher = github();
    const check = createReleaseCheck({ fetch: fetcher });
    await settled(check, clock.now());
    expect(await tile({ APP_VERSION: '1.1.0' }, check)).toMatchObject({ status: 'healthy',
      details: { latestVersion: '1.1.0', available: false, channel: 'stable' }, message: 'This install runs 1.1.0, the latest release.' });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([releasesApiUrl]);
    // A nightly as GitHub's latest release, flagged or not, is never a stable release.
    for (const body of [release('v1.2.0-nightly.3', { prerelease: true }), release('v1.2.0-nightly.3')])
      expect(await settled(createReleaseCheck({ fetch: answer(body) }), clock.now())).toBeNull();
    // A stable install never compares a nightly it somehow runs.
    expect(await tile({ APP_VERSION: '1.2.0-nightly.3' }, check)).toMatchObject({ status: 'not_configured', details: null });
  });
  it('says when the list holds no release or nightly prerelease of the running major', async () => {
    const previous = setLogSink(() => undefined);
    try {
      // A lower major's release and a higher major's nightly are no answer either.
      const empty = createReleaseCheck({ fetch: answer([release('v2.0.0-nightly.1', { prerelease: true }), release('v0.9.0'),
        release('v1.3.0-nightly.1', { draft: true, prerelease: true })]), channel: 'nightly', major: 1 });
      await settled(empty, clock.now());
      expect(empty.failure?.()).toBe('not_found');
      expect(await tile(nightlyEnv, empty)).toMatchObject({ status: 'unavailable', details: null,
        message: expect.stringContaining("No release or nightly prerelease of this install's major version") });
      const unusable = createReleaseCheck({ fetch: answer(release('v1.2.0-nightly.3', { prerelease: true })), channel: 'nightly', major: 1 });
      await settled(unusable, clock.now());
      expect(unusable.failure?.()).toBe('failed');
    } finally { setLogSink(previous); }
  });
  it('tells an install of a newer major release, which waits for the owner, while the running major stays automatic', async () => {
    const on = { UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.4.0-nightly.3' };
    const nightlies = [release('v1.4.0-nightly.4', { prerelease: true }), release('v1.4.0-nightly.3', { prerelease: true })];
    // The newest release of a higher major, never its nightly.
    const major = createReleaseCheck({ fetch: answer([release('v2.1.0-nightly.1', { prerelease: true }), release('v2.0.0'), release('v2.0.0-nightly.2', { prerelease: true }),
      ...nightlies]), channel: 'nightly', major: 1 });
    expect(await settled(major, clock.now())).toMatchObject({ version: '1.4.0-nightly.4',
      newerMajor: { version: '2.0.0', url: 'https://github.com/plaingym/plaingym/releases/tag/v2.0.0' } });
    expect(await tile(on, major)).toMatchObject({ status: 'warning',
      details: { currentVersion: '1.4.0-nightly.3', latestVersion: '2.0.0', available: true, channel: 'nightly',
        releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v2.0.0' },
      message: 'Version 2.0.0 is available. This install runs 1.4.0-nightly.3. Run the updater on the server to install it.' });
    // On the newest nightly of its major, and with no release or nightly of its major left in the list, it still hears of it.
    expect(await tile({ ...on, APP_VERSION: '1.4.0-nightly.4' }, major)).toMatchObject({ details: { latestVersion: '2.0.0', available: true } });
    const only = createReleaseCheck({ fetch: answer([release('v2.0.0')]), channel: 'nightly', major: 1 });
    expect(await settled(only, clock.now())).toMatchObject({ version: '2.0.0', newerMajor: { version: '2.0.0' } });
    expect(await tile(on, only)).toMatchObject({ status: 'warning', details: { latestVersion: '2.0.0', available: true } });
    // An automatic update of the running major that is held back is said first.
    const changed = nightly({ attempt: attempt({ result: 'skipped', reason: 'migrations_changed', fromVersion: 'v1.4.0-nightly.3', toVersion: 'v1.4.0-nightly.4' }) });
    const held = await tile(on, major, changed);
    expect(held).toMatchObject({ status: 'warning', details: { latestVersion: '1.4.0-nightly.4', available: true } });
    expect(held.message).toContain('It changes the database, so it doesn\'t install by itself');
    // Without a newer major the running major's newer nightly is offered as before.
    const minor = createReleaseCheck({ fetch: answer(nightlies), channel: 'nightly', major: 1 });
    const offered = await settled(minor, clock.now());
    expect(offered).toMatchObject({ version: '1.4.0-nightly.4' });
    expect(offered).not.toHaveProperty('newerMajor');
    expect(await tile(on, minor)).toMatchObject({ status: 'healthy', details: { latestVersion: '1.4.0-nightly.4', available: false },
      message: 'Version 1.4.0-nightly.4 is newer. It installs automatically unless it changes the database; this install runs 1.4.0-nightly.3.' });
    // A nightly of the next minor installs by itself only without a database change, and a newer major still follows it.
    const next = createReleaseCheck({ fetch: answer([release('v1.5.0-nightly.1', { prerelease: true }), ...nightlies]), channel: 'nightly', major: 1 });
    await settled(next, clock.now());
    expect(await tile({ ...on, APP_VERSION: '1.4.0-nightly.4' }, next)).toMatchObject({ status: 'warning',
      details: { latestVersion: '1.5.0-nightly.1', available: true }, message: expect.stringContaining('installs it only if it doesn\'t change the database') });
    const nextAndMajor = createReleaseCheck({ fetch: answer([release('v2.0.0'), release('v1.5.0-nightly.1', { prerelease: true }), ...nightlies]), channel: 'nightly', major: 1 });
    await settled(nextAndMajor, clock.now());
    expect(await tile(on, nextAndMajor)).toMatchObject({ status: 'warning', details: { latestVersion: '2.0.0', available: true } });
  });
});

describe('the version "Update now" may ask for', () => {
  const now = clock.now(), url = (version: string) => `https://github.com/plaingym/plaingym/releases/tag/v${version}`;
  it('is the newer release the check offers, with its release page', async () => {
    expect(await offeredUpdate({ APP_VERSION: '1.2.0' }, now, check('1.3.0'))).toEqual({ version: '1.3.0', releaseUrl: url('1.3.0') });
    expect(await offeredUpdate({ APP_VERSION: 'v1.2.0' }, now, check('1.2.1'))).toEqual({ version: '1.2.1', releaseUrl: url('1.2.1') });
    expect(await offeredUpdate({ APP_VERSION: '1.2.0' }, now, check('2.0.0'))).toEqual({ version: '2.0.0', releaseUrl: url('2.0.0') });
  });
  it('is nothing when nothing newer is offered, or the check can\'t offer anything', async () => {
    for (const env of [{ APP_VERSION: '1.3.0' }, { APP_VERSION: '1.4.0' }, { APP_VERSION: '0.0.0' }, { APP_VERSION: '0.0.0-dev' },
      { APP_VERSION: '1.3.0-nightly.1' }, { APP_VERSION: '1.2.0', UPDATE_CHECK: 'off' }, { APP_VERSION: '1.2.0', RELEASE_REPOSITORY: 'not a repository' },
      { APP_VERSION: '1.2.0', TENANCY: 'multi' }])
      expect(await offeredUpdate(env, now, check('1.3.0')), JSON.stringify(env)).toBeNull();
    expect(await offeredUpdate({ APP_VERSION: '1.2.0' }, now, { latest: async () => null })).toBeNull();
  });
  it('offers a newer major over the running major\'s newest on the nightly channel', async () => {
    const env = { APP_VERSION: '1.4.0-nightly.4', UPDATE_CHANNEL: 'nightly' };
    const nightlies: ReleaseCheck = { latest: async (at) => ({ version: '1.5.0-nightly.1', url: url('1.5.0-nightly.1'), checkedAt: at }) };
    expect(await offeredUpdate(env, now, nightlies)).toEqual({ version: '1.5.0-nightly.1', releaseUrl: url('1.5.0-nightly.1') });
    const withMajor: ReleaseCheck = { latest: async (at) => ({ version: '1.5.0-nightly.1', url: url('1.5.0-nightly.1'), checkedAt: at,
      newerMajor: { version: '2.0.0', url: url('2.0.0') } }) };
    expect(await offeredUpdate(env, now, withMajor)).toEqual({ version: '2.0.0', releaseUrl: url('2.0.0') });
  });
  it('reads UPDATER=sidecar as the updater container and anything else as the server\'s update.sh', () => {
    expect(updaterMode({ UPDATER: 'sidecar' })).toBe('sidecar');
    expect(updaterMode({ UPDATER: ' sidecar\n' })).toBe('sidecar');
    for (const value of [undefined, '', 'host', 'Sidecar', 'true']) expect(updaterMode({ UPDATER: value }), String(value)).toBe('host');
  });
});
describe('update_available tile', () => {
  it('warns for a newer minor or major and names both versions and the changelog', async () => {
    expect(await tile({})).toMatchObject({ status: 'warning', details: { currentVersion: '1.2.0', latestVersion: '1.3.0', available: true,
      releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.3.0' } });
    expect(await tile({}, check('2.0.0'))).toMatchObject({ status: 'warning', details: { available: true } });
  });
  it('points a minor or major to the updater on the server, or with the updater container to Update now and its version', async () => {
    const host = await tile({}), sidecar = await tile({ UPDATER: 'sidecar' });
    expect(host.message).toBe('Version 1.3.0 is available. This install runs 1.2.0. Run the updater on the server to install it.');
    expect(sidecar).toMatchObject({ status: 'warning', details: { latestVersion: '1.3.0', available: true },
      message: 'Version 1.3.0 is available. This install runs 1.2.0. Install it with Update now in Settings → Updates.' });
    const nightlyMinor = { UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.2.0' };
    expect((await tile(nightlyMinor)).message).toContain('install it by hand on the server with update.sh');
    expect((await tile({ ...nightlyMinor, UPDATER: 'sidecar' })).message).toContain('If it does, install it with Update now in Settings → Updates.');
    // A newer target from the updater's last attempt: the server's update.sh can take it, Update now offers only what the
    // release check read, so the tile names that version.
    const ahead = nightly({ attempt: attempt({ result: 'skipped', reason: 'pull_failed', toVersion: 'v1.4.0' }) });
    expect(await tile({}, check('1.3.0'), ahead)).toMatchObject({ details: { latestVersion: '1.4.0' } });
    const offered = await offeredUpdate({ APP_VERSION: '1.2.0', UPDATER: 'sidecar' }, clock.now(), check('1.3.0'));
    expect(await tile({ UPDATER: 'sidecar' }, check('1.3.0'), ahead)).toMatchObject({ details: { latestVersion: offered?.version, releaseUrl: offered?.releaseUrl },
      message: expect.stringContaining('Update now') });
    // A held patch says to use Update now there too, and the server's own steps elsewhere.
    const off = nightly({ enabled: false });
    expect((await tile({}, check('1.2.5'), off)).message).toContain('update by hand as the updating guide describes');
    expect((await tile({ UPDATER: 'sidecar' }, check('1.2.5'), off)).message).toContain('To install it now, use Update now in Settings → Updates.');
    // Not while the updater has gone quiet (Update now waits for it too), nor while Update now offers a newer major instead.
    const quiet = nightly({ attempt: attempt({ attemptedAt: new Date(clock.now().getTime() - (staleAfterHours + 1) * hour).toISOString() }) });
    const quietTile = await tile({ UPDATER: 'sidecar' }, check('1.2.5'), quiet);
    expect(quietTile.message).toContain("update by hand as the NAS guide's Updates section describes");
    expect(quietTile.message).not.toContain('Update now');
    const withMajor: ReleaseCheck = { latest: async (at) => ({ version: '1.4.0-nightly.5', url: 'https://github.com/plaingym/plaingym/releases/tag/v1.4.0-nightly.5',
      checkedAt: at, newerMajor: { version: '2.0.0', url: 'https://github.com/plaingym/plaingym/releases/tag/v2.0.0' } }) };
    const majorEnv = { UPDATE_CHANNEL: 'nightly', APP_VERSION: '1.4.0-nightly.3', UPDATER: 'sidecar' };
    expect(await offeredUpdate(majorEnv, clock.now(), withMajor)).toMatchObject({ version: '2.0.0' });
    const heldTile = await tile(majorEnv, withMajor, off);
    expect(heldTile).toMatchObject({ details: { latestVersion: '1.4.0-nightly.5', available: true } });
    expect(heldTile.message).toContain("update by hand as the NAS guide's Updates section describes");
    expect(heldTile.message).not.toContain('Update now');
    // A quiet updater container is what to check there too, not the host's timer.
    const quietMajor = await tile(majorEnv, withMajor, quiet);
    expect(quietMajor.message).toContain("project's updater container is running");
    expect(quietMajor.message).not.toContain('systemctl');
    expect(quietMajor.message).toContain("update by hand as the NAS guide's Updates section describes");
  });
  it('stays healthy for the same version and for a patch, which applies by itself', async () => {
    expect(await tile({}, check('1.2.0'))).toMatchObject({ status: 'healthy', details: { available: false } });
    expect(await tile({}, check('1.2.5'))).toMatchObject({ status: 'healthy', details: { available: false, latestVersion: '1.2.5' } });
    expect(await tile({}, check('1.2.0'))).toMatchObject({ message: 'This install runs 1.2.0, the latest release.' });
    expect(await tile({}, check('1.1.0'))).toMatchObject({ status: 'healthy', details: { available: false },
      message: 'This install runs 1.2.0, newer than the latest published release, 1.1.0.' });
  });
  it('is unavailable while no release has been read, and never throws', async () => {
    expect(await tile({}, { latest: async () => null })).toMatchObject({ status: 'unavailable', details: null });
  });
  it('answers unavailable, with no check time, without waiting for a first check that is still running', async () => {
    const hanging = createReleaseCheck({ fetch: () => new Promise<Response>(() => undefined) });
    expect(await tile({}, hanging)).toMatchObject({ status: 'unavailable', checkedAt: null, details: null, message: expect.stringContaining('for the first time') });
  });
  it('tells a request that failed from the first one still running: unavailable with the time it failed, and its own message', async () => {
    const failing = createReleaseCheck({ fetch: async () => { throw new TypeError('fetch failed'); } });
    await failing.latest(clock.now());
    await flush();
    const result = await tile({}, failing);
    expect(result).toMatchObject({ status: 'unavailable', checkedAt: clock.now().toISOString(), details: null,
      message: expect.stringContaining('could not be read from GitHub') });
    // No environment variable on the owner's screen: the updating guide names it.
    expect(result.message).not.toContain('UPDATE_CHECK');
  });
  describe('a failed release check', () => {
    /** Runs one check against `fetcher`, returning the tile and the log lines it wrote. */
    async function failed(fetcher: typeof fetch) {
      const lines: string[] = [], previous = setLogSink(line => lines.push(line));
      try {
        const check = createReleaseCheck({ fetch: fetcher });
        await check.latest(clock.now());
        await flush();
        return { result: await tile({}, check), check, lines: lines.map(line => JSON.parse(line) as Record<string, unknown>) };
      } finally { setLogSink(previous); }
    }
    it('says no stable release exists for a 404, and logs the status', async () => {
      const { result, lines } = await failed(answer({ message: 'Not Found' }, 404));
      expect(result).toMatchObject({ status: 'unavailable', checkedAt: clock.now().toISOString(), details: null,
        message: expect.stringContaining('No stable release has been published yet') });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: 'info', event: 'health.release_check_failed', status: 404, reason: 'http' });
    });
    it('tells an install following another RELEASE_REPOSITORY to check it on a 404', async () => {
      const previous = setLogSink(() => undefined);
      try {
        const check = createReleaseCheck({ fetch: answer({ message: 'Not Found' }, 404), repository: 'someone/fork' });
        await settled(check, clock.now());
        const result = await tile({ RELEASE_REPOSITORY: 'someone/fork' }, check);
        expect(result).toMatchObject({
          status: 'unavailable', checkedAt: clock.now().toISOString(), details: null,
          message: expect.stringContaining("No stable release was found in this install's release repository"),
        });
        expect(result.message).not.toContain('RELEASE_REPOSITORY');
      } finally { setLogSink(previous); }
    });
    it('keeps the default text when RELEASE_REPOSITORY names the default repository in other letter case', async () => {
      const previous = setLogSink(() => undefined);
      try {
        const check = createReleaseCheck({ fetch: answer({ message: 'Not Found' }, 404) });
        await settled(check, clock.now());
        expect((await tile({ RELEASE_REPOSITORY: 'PlainGym/PlainGym' }, check)).message).toContain('No stable release has been published yet');
      } finally { setLogSink(previous); }
    });
    it('logs a 404 at info level once per run of 404s, and warns on other failures', async () => {
      const lines: string[] = [], previous = setLogSink(line => lines.push(line));
      try {
        let status = 404;
        const check = createReleaseCheck({ fetch: async () => new Response('', { status }) });
        await settled(check, clock.now());
        await settled(check, new Date(clock.now().getTime() + hour));
        expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toMatchObject([
          { level: 'info', event: 'health.release_check_failed', status: 404, reason: 'http' },
        ]);
        status = 500;
        await settled(check, new Date(clock.now().getTime() + 2 * hour));
        status = 404;
        await settled(check, new Date(clock.now().getTime() + 3 * hour));
        expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toMatchObject([
          { level: 'info', event: 'health.release_check_failed', status: 404, reason: 'http' },
          { level: 'warn', event: 'health.release_check_failed', status: 500, reason: 'http' },
          { level: 'info', event: 'health.release_check_failed', status: 404, reason: 'http' },
        ]);
      } finally { setLogSink(previous); }
    });
    it.each([
      ['a 500', answer('', 500), 500, 'http'],
      ['a thrown fetch', async () => { throw new TypeError('fetch failed for https://api.github.com/secret'); }, null, 'network'],
      ['a pre-release', answer(release('v9.0.0', { prerelease: true })), null, 'unusable'],
      ['a body that is not JSON', answer('<html>'), null, 'unusable'],
      ['a body that is null', answer('null'), null, 'unusable'],
      ['a body cut off by a dropped connection', async () => new Response(new ReadableStream({
        pull(controller) { controller.error(new TypeError('terminated')); } })), null, 'network'],
    ])('says the release could not be read for %s, and logs its kind', async (_name, fetcher, status, reason) => {
      const { result, lines } = await failed(fetcher as typeof fetch);
      expect(result.message).toContain('could not be read from GitHub');
      expect(lines).toHaveLength(1);
      expect(Object.keys(lines[0]!).sort()).toEqual(['event', 'level', 'reason', 'status', 'time']);
      expect(lines[0]).toMatchObject({ event: 'health.release_check_failed', status, reason });
      expect(lines[0]).not.toHaveProperty('error');
      expect(JSON.stringify(lines)).not.toMatch(/github\.com|secret/);
    });
    it('forgets the 404 once a good answer arrives', async () => {
      let found = false;
      const previous = setLogSink(() => undefined);
      try {
        const check = createReleaseCheck({ fetch: async () => found ? new Response(JSON.stringify(release('v1.3.0'))) : new Response('', { status: 404 }) });
        await settled(check, clock.now());
        expect(check.failure?.()).toBe('not_found');
        found = true;
        expect((await settled(check, new Date(clock.now().getTime() + hour)))?.version).toBe('1.3.0');
        expect(check.failure?.()).toBeNull();
        expect(await tile({}, check)).toMatchObject({ status: 'warning', details: { latestVersion: '1.3.0' } });
      } finally { setLogSink(previous); }
    });
  });
  describe('a newer patch', () => {
    it('names and links the attempt target when it is ahead of the cached release', async () => {
      const result = await tile({}, check('1.2.4'), nightly({ attempt: attempt({ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.5' }) }));
      expect(result).toMatchObject({ status: 'warning', details: { latestVersion: '1.2.5', releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.2.5' } });
      expect(result.message).toContain('1.2.5');
      expect(result.message).not.toContain('1.2.4');
    });
    it('announces a patch for an old install that has never reported a check', async () => {
      expect(await tile({}, check('1.2.5'), nightly({ attempt: null, firstSeen: new Date(clock.now().getTime() - 51 * hour).toISOString() })))
        .toMatchObject({ status: 'warning', details: { available: true }, message: expect.stringContaining('first seen more than two days ago') });
    });
    it.each(['release_list_unavailable', 'manifest_unavailable', 'pull_failed', 'snapshot_failed', 'check_failed'] as const)('waits for two consecutive transient skips: %s', async reason => {
      const skipped = attempt({ result: 'skipped', reason, toVersion: 'v1.2.5' });
      expect(await tile({}, check('1.2.5'), nightly({ attempt: skipped }))).toMatchObject({ details: { available: false } });
      expect(await tile({}, check('1.2.5'), nightly({ attempt: skipped, previousAttempt: { ...skipped, attemptedAt: '2026-11-02T12:00:00Z' } })))
        .toMatchObject({ details: { available: true } });
    });
    const patch = check('1.2.5');
    const stale = new Date(clock.now().getTime() - (staleAfterHours + 1) * hour).toISOString();
    it.each([
      ['automatic updates are off', nightly({ enabled: false })],
      ['the last attempt skipped', nightly({ attempt: attempt({ result: 'skipped', reason: 'backups_not_configured' }) })],
      ['the last attempt skipped on a bad signature', nightly({ attempt: attempt({ result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.5' }) })],
      ['the last attempt was rolled back', nightly({ attempt: attempt({ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.5' }) })],
      ['the last attempt failed', nightly({ attempt: attempt({ result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.5' }) })],
      ['no check has run for days', nightly({ attempt: attempt({ attemptedAt: stale }) })],
    ])('raises the banner when %s', async (_name, state) => {
      const result = await tile({}, patch, state);
      expect(result).toMatchObject({ status: 'warning', details: { available: true, currentVersion: '1.2.0', latestVersion: '1.2.5',
        releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.2.5' } });
      expect(result.message).toContain('has not installed by itself');
    });
    it('says why: the switch, or the reason the last attempt gave', async () => {
      // One sentence about the switch, then the step: the banner stays at three sentences.
      expect((await tile({}, patch, nightly({ enabled: false }))).message).toBe('Version 1.2.5, a patch release, has not installed by itself; this install runs 1.2.0. '
        + 'Automatic updates are off; you can turn them on in Settings → Updates. To install it now, update by hand as the updating guide describes.');
      expect((await tile({}, patch, nightly({ attempt: attempt({ result: 'skipped', reason: 'backups_not_configured' }) }))).message)
        .toContain("Backups aren't set up");
    });
    it('points to the by-hand update only where that is the right step: the switch off, or a stopped timer', async () => {
      for (const state of [nightly({ enabled: false }), nightly({ attempt: attempt({ attemptedAt: stale }) })]) {
        const { message } = await tile({}, patch, state);
        expect(message).toContain('update by hand as the updating guide describes');
        expect(message).not.toContain('Run the updater');
      }
    });
    it.each(['signature_invalid', 'digest_mismatch', 'manifest_invalid', 'migration_in_patch'] as const)(
      'says not to install a release the updater refused on purpose by hand: %s', async (reason) => {
        const { message } = await tile({}, patch, nightly({ attempt: attempt({ result: 'skipped', reason, toVersion: 'v1.2.5' }) }));
        expect(message).toContain('Do not install this release by hand: wait for a fixed release.');
        expect(message).not.toContain('update by hand');
        expect(message).not.toContain('Run the updater');
      });
    it.each([
      ['skipped', 'backups_not_configured'], ['skipped', 'release_list_unavailable'], ['rolled_back', 'health_check_failed'], ['failed', 'rollback_failed'],
    ] as const)('leaves the advice to the reason when the last attempt %s: %s', async (result, reason) => {
      const { message } = await tile({}, patch, nightly({ attempt: attempt({ result, reason, toVersion: 'v1.2.5' }) }));
      expect(message).not.toContain('by hand');
      expect(message).not.toContain('Run the updater');
    });
    it.each([
      ['skipped', 'signature_invalid'], ['rolled_back', 'health_check_failed'], ['failed', 'rollback_failed'],
    ] as const)('stays quiet when the last attempt (%s: %s) was about an older release than the newest one', async (result, reason) => {
      expect(await tile({}, patch, nightly({ attempt: attempt({ result, reason, toVersion: 'v1.2.4' }) })))
        .toMatchObject({ status: 'healthy', details: { available: false, latestVersion: '1.2.5' } });
    });
    it('still holds the release the last attempt was about, and one it cannot compare', async () => {
      for (const toVersion of ['v1.2.5', '1.2.5', '0.0.0-dev', null])
        expect(await tile({}, patch, nightly({ attempt: attempt({ result: 'skipped', reason: 'no_signing_key', toVersion }) })), String(toVersion))
          .toMatchObject({ status: 'warning', details: { available: true } });
    });
    it('holds a newer patch back for the switch and the timer however old the last attempt was about', async () => {
      const older = { result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.4' } as const;
      expect(await tile({}, patch, nightly({ enabled: false, attempt: attempt(older) }))).toMatchObject({ status: 'warning', details: { available: true } });
      expect(await tile({}, patch, nightly({ attempt: attempt({ ...older, attemptedAt: stale }) }))).toMatchObject({ status: 'warning', details: { available: true } });
    });
    it.each([
      ['the last check found nothing newer', nightly()],
      ['the last check installed an update', nightly({ attempt: attempt({ result: 'updated', toVersion: 'v1.2.4' }) })],
      ['automatic updates were just turned back on', nightly({ attempt: attempt({ result: 'skipped', reason: 'disabled' }) })],
      ['no check has run yet', nightly({ attempt: null })],
    ])("stays quiet when %s, since tonight's check installs it", async (_name, state) => {
      expect(await tile({}, patch, state)).toMatchObject({ status: 'healthy', details: { available: false, latestVersion: '1.2.5' },
        message: 'Version 1.2.5 is a patch release. It applies automatically; this install runs 1.2.0.' });
    });
    it('stays quiet when the setting and attempt cannot be read', async () => {
      expect(await tile({}, patch, new Error('database down'))).toMatchObject({ status: 'healthy', details: { available: false } });
    });
    it('checks for a newer attempt target even when the cache does not name a patch', async () => {
      for (const version of ['1.3.0', '1.2.0', '1.1.0']) {
        const { automatic } = await probe({}, check(version), nightly({ enabled: false }));
        expect(automatic, version).toHaveBeenCalledTimes(1);
      }
      expect(await tile({}, check('1.3.0'), nightly({ enabled: false }))).toMatchObject({
        message: 'Version 1.3.0 is available. This install runs 1.2.0. Run the updater on the server to install it.' });
    });
  });
  describe('the repository', () => {
    afterEach(() => { vi.unstubAllGlobals(); });
    const readFrom = async (env: NodeJS.ProcessEnv, name: string) => {
      const page = `https://github.com/${name}/releases/tag/v1.3.0`;
      const fetcher = vi.fn(async () => new Response(JSON.stringify(release('v1.3.0', { html_url: page }))));
      vi.stubGlobal('fetch', fetcher);
      const provider = createUpdateAvailableProvider({ env: { APP_VERSION: '1.2.0', ...env }, automatic: async () => nightly() });
      const first = healthTileSchema.parse(await provider.read(context));
      await flush();
      return { fetcher, first, second: healthTileSchema.parse(await provider.read(context)), page };
    };
    it('is read from RELEASE_REPOSITORY, the one the updater follows', async () => {
      const { fetcher, first, second, page } = await readFrom({ RELEASE_REPOSITORY: ' example/read-from ' }, 'example/read-from');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(firstUrl(fetcher)).toBe(releasesApiUrlFor('example/read-from'));
      expect(first.status).toBe('unavailable');
      expect(second).toMatchObject({ status: 'warning', details: { latestVersion: '1.3.0', releaseUrl: page } });
    });
    it('is the official one when unset or empty', async () => {
      expect(releaseRepository({})).toBe('plaingym/plaingym');
      const { fetcher } = await readFrom({ RELEASE_REPOSITORY: '  ' }, 'plaingym/plaingym');
      expect(firstUrl(fetcher)).toBe(releasesApiUrl);
    });
    it.each(['example', 'a/b/c', 'https://github.com/example/app', 'exa mple/app', '../..', './repo', 'owner/...'])('warns and raises the banner when %s is not owner/name', async (value) => {
      const { fetcher, first } = await readFrom({ RELEASE_REPOSITORY: value }, 'plaingym/plaingym');
      expect(first).toMatchObject({ status: 'warning', details: { available: true, releaseUrl: null }, message: expect.stringContaining('Patch releases can\'t install') });
      expect(first.message).not.toContain('RELEASE_REPOSITORY');
      expect(releaseRepository({ RELEASE_REPOSITORY: value })).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    });
  });
  it('is not set up for hosted mode, when switched off, and for a build that is not a release', async () => {
    const never: ReleaseCheck = { latest: vi.fn(async () => null) };
    for (const env of [{ TENANCY: 'multi' }, { UPDATE_CHECK: 'off' }, { UPDATE_CHECK: 'no' }, { UPDATE_CHECK: 'disabled' },
      { APP_VERSION: 'dev' }, { APP_VERSION: '1.2.0-rc.1' }, { APP_VERSION: '1.2.0+14.gabc1234' }, { APP_VERSION: '0.0.0' }]) {
      expect(await tile(env, never), JSON.stringify(env)).toMatchObject({ status: 'not_configured', details: null });
    }
    expect(never.latest).not.toHaveBeenCalled();
  });
  it('checks when the switch is unset, empty or on', async () => {
    for (const value of [undefined, '', 'on', 'ON', 'true', '1']) {
      expect(await tile(value === undefined ? {} : { UPDATE_CHECK: value }), String(value)).toMatchObject({ status: 'warning' });
    }
  });
});

function server(principal: Principal, gym = gymA, provider: ReturnType<typeof createUpdateAvailableProvider> | null = createUpdateAvailableProvider({ env: { APP_VERSION: '1.2.0' }, check: check('1.3.0'), automatic: async () => nightly() })) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => { c.set('context', { gym: { gymId: gym, timezone: 'UTC', enabledModules: new Set() }, principal, clock, requestId: 'test' }); await next(); });
  app.onError((error, c) => c.json(errorResponse(error, 'test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createUpdateRoutes(provider ? () => provider : undefined) }).mount(app, authorize, new Set());
  return app;
}
describe('GET /api/health/update', () => {
  it.each(staffRoles)('is for settings managers only: %s', async (role) => {
    const response = await server({ kind: 'staff', gymId: gymA, userId: 'u', roles: [role] }).request('/api/health/update');
    expect(response.status).toBe(role === 'owner' || role === 'admin' ? 200 : 403);
    if (response.ok) {
      expect(updateAvailableResponseSchema.parse(await response.json()).data).toMatchObject({ status: 'warning', details: { available: true } });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });
  it('refuses anonymous, kiosk and member principals and another gym\'s staff', async () => {
    expect((await server({ kind: 'anonymous' }).request('/api/health/update')).status).toBe(401);
    expect((await server({ kind: 'kiosk', gymId: gymA, deviceId: 'd' }).request('/api/health/update')).status).toBe(403);
    expect((await server({ kind: 'member', userId: 'u', scope: { gymId: gymA, householdId: 'h', role: 'payer' } }).request('/api/health/update')).status).toBe(403);
    expect((await server({ kind: 'staff', gymId: gymB, userId: 'u', roles: ['owner'] }, gymA).request('/api/health/update')).status).toBeGreaterThanOrEqual(403);
  });
  it('answers unavailable instead of failing when the check breaks', async () => {
    const broken = { id: 'update_available', permission: 'settings.manage', schema: healthTileSchema, read: async () => { throw new Error('boom'); } } as never;
    const response = await server({ kind: 'staff', gymId: gymA, userId: 'u', roles: ['owner'] }, gymA, broken).request('/api/health/update');
    expect(response.status).toBe(200);
    expect(updateAvailableResponseSchema.parse(await response.json()).data.status).toBe('unavailable');
  });
  it("reads the environment the runtime configures, as the Health page's tile does", async () => {
    const owner: Principal = { kind: 'staff', gymId: gymA, userId: 'u', roles: ['owner'] };
    const read = async () => updateAvailableResponseSchema.parse(await (await server(owner, gymA, null).request('/api/health/update')).json()).data;
    try {
      configureUpdateRoutes({ env: { APP_VERSION: '1.2.0', UPDATE_CHECK: 'off' }, check: check('1.3.0'), automatic: async () => nightly() });
      expect(await read()).toMatchObject({ status: 'not_configured', details: null });
      configureUpdateRoutes({ env: { APP_VERSION: '1.2.0' }, check: check('1.3.0'), automatic: async () => nightly() });
      expect(await read()).toMatchObject({ status: 'warning', details: { latestVersion: '1.3.0' } });
      configureUpdateRoutes({ env: { APP_VERSION: '1.2.0' }, check: check('1.2.5'), automatic: async () => nightly({ enabled: false }) });
      expect(await read()).toMatchObject({ status: 'warning', details: { latestVersion: '1.2.5', available: true } });
    } finally { configureUpdateRoutes({}); }
  });
});
