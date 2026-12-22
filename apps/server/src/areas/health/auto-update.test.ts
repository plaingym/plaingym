// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, staffRoles, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { healthTileSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { DeliveryError } from '../../infra/email/index.js';
import { createStaffDirectory } from '../../infra/auth/staff-directory.js';
import { createAutoUpdateSettings } from '../settings/auto-update.js';
import messages from '../../../../../locales/en/health/auto-update.json' with { type: 'json' };
import portugueseMessages from '../../../../../locales/pt-BR/health/auto-update.json' with { type: 'json' };
import { withLocale } from '../../core/language.js';
import {
  autoUpdateAttemptAction, autoUpdateAttemptSchema, autoUpdateReasons, createAutoUpdateAttempts, createAutoUpdateHealthProvider, createAutoUpdateStateReader, createRequestAutoUpdateStateReader, checkInGraceMs, classifyAttempt, patchHoldReason,
  describeAttempt, type AutoUpdateAttempt, type AutoUpdateState,
} from './auto-update.js';
import { createAutoUpdateCommand } from './auto-update.cli.js';
import { createAutoUpdateNotices } from './auto-update.notices.js';
import { createHealthService } from './status.js';
import { createUpdateAvailableProvider } from './updates.js';

const db = useTestDatabase(), factory = createFactories(db);
async function fixture() {
  const gymId = uuidv7();
  await factory('gyms', gymId, { timezone: 'Australia/Sydney' });
  const clock = new TestClock('2026-11-03T16:30:00Z'), user = await factory('authUser', gymId);
  const settings = createAutoUpdateSettings({ scope: db.forGym, clock, staffNames: createStaffDirectory(() => db.system.db, 'single').names });
  const attempts = createAutoUpdateAttempts({ scope: db.forGym, clock });
  // The running version is pinned below the tests' requests (1.3.0), so a checkout at a release tag reads the same.
  const provider = createAutoUpdateHealthProvider({ scope: db.forGym, settings, tenancy: 'single', env: { APP_VERSION: '1.2.3' } });
  const tile = async () => healthTileSchema.parse(await provider.read({ gymId, roles: ['owner'], clock }));
  const turn = async (enabled: boolean) => settings.update({ gymId, actor: { kind: 'user', userId: user.id } },
    { enabled, revision: (await settings.get(gymId)).revision });
  const io = () => { const out: string[] = [], err: string[] = []; return { out, err, io: { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) } }; };
  const command = (options: Parameters<typeof createAutoUpdateCommand>[0] = {}) => createAutoUpdateCommand({ env: { TENANCY: 'single', APP_ENCRYPTION_KEY: '07'.repeat(32), APP_VERSION: '1.2.3' }, clock, scope: db.forGym,
    resolveGymId: async () => gymId, settings, backups: async () => true, restoring: async () => false, hasGym: async () => true, ...options });
  return { gymId, clock, user, settings, attempts, tile, turn, io, command };
}
const at = (iso: string) => new Date(iso).toISOString();
const attempt = (fields: Partial<AutoUpdateAttempt>): AutoUpdateAttempt =>
  ({ attemptedAt: at('2026-11-03T16:05:00Z'), result: 'up_to_date', reason: null, fromVersion: 'v1.2.3', toVersion: null, ...fields });

describe('automatic update attempts', () => {
  it('accepts each result only with the facts it can know', () => {
    const valid: Partial<AutoUpdateAttempt>[] = [{}, { result: 'updated', toVersion: 'v1.2.4' },
      { result: 'skipped', reason: 'backups_not_configured' }, { result: 'skipped', reason: 'version_unknown', fromVersion: null },
      { result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.4' }, { result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4' },
      { result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4' }, { fromVersion: '0.0.0-dev' }];
    for (const fields of valid) expect(autoUpdateAttemptSchema.safeParse(attempt(fields)).success, JSON.stringify(fields)).toBe(true);
    const invalid: Partial<AutoUpdateAttempt>[] = [{ reason: 'disabled' }, { toVersion: 'v1.2.4' }, { fromVersion: null },
      { result: 'updated' }, { result: 'skipped' }, { result: 'skipped', reason: 'health_check_failed' },
      { result: 'rolled_back', reason: 'snapshot_failed', toVersion: 'v1.2.4' }, { result: 'failed', reason: null, toVersion: 'v1.2.4' },
      { fromVersion: 'latest' }, { fromVersion: 'v1.2.3; rm -rf /' }, { attemptedAt: 'yesterday' }];
    for (const fields of invalid) expect(autoUpdateAttemptSchema.safeParse(attempt(fields)).success, JSON.stringify(fields)).toBe(false);
    expect(autoUpdateAttemptSchema.safeParse({ ...attempt({}), extra: true }).success).toBe(false);
  });
  it('takes a failure count and an outage start only where they fit', () => {
    const recovery = { result: 'rolled_back', reason: 'rollback_failed', toVersion: 'v1.2.4', downAt: at('2026-11-03T15:02:00Z') } as const;
    const valid: Partial<AutoUpdateAttempt>[] = [recovery, { ...recovery, failures: 1 }, { result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4', failures: 1 },
      { result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', failures: 3 }, { result: 'skipped', reason: 'repeated_failure', toVersion: 'v1.2.4', failures: 2 }];
    for (const fields of valid) expect(autoUpdateAttemptSchema.safeParse(attempt(fields)).success, JSON.stringify(fields)).toBe(true);
    const invalid: Partial<AutoUpdateAttempt>[] = [{ failures: 1 }, { result: 'updated', toVersion: 'v1.2.4', failures: 1 },
      { result: 'skipped', reason: 'repeated_failure', toVersion: 'v1.2.4', failures: 1 }, { result: 'skipped', reason: 'repeated_failure', failures: 2 },
      { result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', downAt: at('2026-11-03T15:02:00Z') },
      { ...recovery, downAt: at('2026-11-03T17:00:00Z') }, { ...recovery, failures: 0 }, { result: 'skipped', reason: 'snapshot_failed', failures: 1 }];
    for (const fields of invalid) expect(autoUpdateAttemptSchema.safeParse(attempt(fields)).success, JSON.stringify(fields)).toBe(false);
  });
  it('takes PostgreSQL and Caddy failures under their own reasons', () => {
    const valid: Partial<AutoUpdateAttempt>[] = [{ result: 'skipped', reason: 'infrastructure_check_failed', toVersion: 'v1.2.4' },
      { result: 'rolled_back', reason: 'infrastructure_failed', toVersion: 'v1.2.4', failures: 1 }];
    for (const fields of valid) expect(autoUpdateAttemptSchema.safeParse(attempt(fields)).success, JSON.stringify(fields)).toBe(true);
    const invalid: Partial<AutoUpdateAttempt>[] = [{ result: 'failed', reason: 'infrastructure_failed', toVersion: 'v1.2.4' },
      { result: 'skipped', reason: 'infrastructure_failed', toVersion: 'v1.2.4' }];
    for (const fields of invalid) expect(autoUpdateAttemptSchema.safeParse(attempt(fields)).success, JSON.stringify(fields)).toBe(false);
  });
  it('words every reason the updater can report', () => {
    for (const reason of Object.values(autoUpdateReasons).flat()) expect(messages, reason).toHaveProperty(['reason.' + reason]);
    expect(Object.values(autoUpdateReasons).flat()).toEqual(expect.arrayContaining(['infrastructure_check_failed', 'infrastructure_failed']));
    // An install back on stable releases that still runs a nightly waits for the next stable minor release.
    expect(autoUpdateReasons.skipped).toContain('waiting_for_stable');
    expect(messages['reason.waiting_for_stable']).toBe('Waiting for the next stable minor release: this install left the nightly channel while on a nightly.');
    expect(autoUpdateAttemptSchema.safeParse(attempt({ result: 'skipped', reason: 'waiting_for_stable', fromVersion: 'v1.2.0-nightly.3' })).success).toBe(true);
  });
  it('records attempts and reads the latest one', async () => {
    const f = await fixture();
    expect(await f.attempts.latest(f.gymId)).toBeNull();
    await f.attempts.record(f.gymId, attempt({ result: 'skipped', reason: 'snapshot_failed', toVersion: 'v1.2.4' }));
    f.clock.advance(86_400_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: at('2026-11-04T16:05:00Z'), result: 'updated', toVersion: 'v1.2.4' }));
    expect(await f.attempts.latest(f.gymId)).toMatchObject({ result: 'updated', toVersion: 'v1.2.4' });
    await expect(f.attempts.record(f.gymId, attempt({ result: 'updated' }))).rejects.toThrow();
  });
});

describe('why a newer patch would not install', () => {
  it('reads the switch and the latest attempt from the database, one gym at a time', async () => {
    const f = await fixture(), other = await fixture(), read = createAutoUpdateStateReader({ scope: db.forGym, settings: f.settings });
    expect(await read(f.gymId, f.clock)).toMatchObject({ enabled: true, attempt: null, previousAttempt: null, firstSeen: f.clock.now().toISOString(), timezone: 'Australia/Sydney' });
    await f.attempts.record(f.gymId, attempt({ result: 'skipped', reason: 'backups_not_configured' }));
    await f.turn(false);
    expect(await read(f.gymId, f.clock)).toMatchObject({ enabled: false, attempt: { result: 'skipped', reason: 'backups_not_configured' } });
    expect((await createAutoUpdateStateReader({ scope: db.forGym })(other.gymId, other.clock))).toMatchObject({ enabled: true, attempt: null });
  });
  it('names a reason only when the nightly update is held back', () => {
    const now = new Date('2026-11-04T10:00:00Z'), recent = attempt({ attemptedAt: at('2026-11-04T04:00:00Z') });
    const hold = (state: AutoUpdateState, isOlder = () => false) => patchHoldReason(state, now, isOlder);
    expect(hold({ enabled: true, attempt: null })).toBeNull();
    expect(hold({ enabled: true, attempt: recent })).toBeNull();
    expect(hold({ enabled: true, attempt: { ...recent, result: 'updated', toVersion: 'v1.2.4' } })).toBeNull();
    expect(hold({ enabled: true, attempt: { ...recent, result: 'skipped', reason: 'disabled' } })).toBeNull();
    expect(hold({ enabled: false, attempt: recent })).toContain('off');
    expect(hold({ enabled: true, attempt: { ...recent, result: 'skipped', reason: 'no_signing_key' } })).toContain('signing key');
    expect(hold({ enabled: true, attempt: { ...recent, result: 'skipped', reason: 'waiting_for_stable', fromVersion: 'v1.2.0-nightly.3' } }))
      .toBe('Waiting for the next stable minor release: this install left the nightly channel while on a nightly.');
    expect(hold({ enabled: true, attempt: { ...recent, result: 'rolled_back', reason: 'startup_failed', toVersion: 'v1.2.4' } })).toContain("didn't start");
    expect(hold({ enabled: true, attempt: { ...recent, result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4' } })).toContain('docker compose ps');
    expect(hold({ enabled: true, attempt: { ...recent, attemptedAt: at('2026-11-02T04:00:00Z') } })).toContain('No nightly update check since');
  });
  it('lets an attempt hold back only the release it was about', () => {
    const now = new Date('2026-11-04T10:00:00Z'), recent = attempt({ attemptedAt: at('2026-11-04T04:00:00Z') });
    const refused: AutoUpdateAttempt = { ...recent, result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.4' };
    const asked: string[] = [];
    expect(patchHoldReason({ enabled: true, attempt: refused }, now, (version) => { asked.push(version); return true; })).toBeNull();
    expect(asked).toEqual(['v1.2.4']);
    expect(patchHoldReason({ enabled: true, attempt: refused }, now, () => false)).toContain('wait for a fixed release');
    // No target (the release list was never read): nothing to compare, so the reason stands.
    expect(patchHoldReason({ enabled: true, attempt: { ...refused, toVersion: null } }, now, () => true)).toContain('wait for a fixed release');
    // The switch and a stopped timer hold every patch back.
    expect(patchHoldReason({ enabled: false, attempt: refused }, now, () => true)).toContain('update by hand');
  });
  it('gives the tile and the banner one verdict', () => {
    const now = new Date('2026-11-04T10:00:00Z'), recent = attempt({ attemptedAt: at('2026-11-04T04:00:00Z') });
    expect(classifyAttempt({ enabled: false, attempt: recent }, now)).toBe('off');
    expect(classifyAttempt({ enabled: true, attempt: null }, now)).toBe('never_run');
    expect(classifyAttempt({ enabled: true, attempt: { ...recent, attemptedAt: at('2026-11-02T04:00:00Z') } }, now)).toBe('stale');
    expect(classifyAttempt({ enabled: true, attempt: { ...recent, result: 'skipped', reason: 'disabled' } }, now)).toBe('resumed');
    expect(classifyAttempt({ enabled: true, attempt: recent }, now)).toBe('ok');
    expect(classifyAttempt({ enabled: true, attempt: { ...recent, result: 'skipped', reason: 'pull_failed', toVersion: 'v1.2.4' } }, now)).toBe('problem');
    // Waiting for the next stable minor release after leaving the nightly channel is expected, not a problem.
    expect(classifyAttempt({ enabled: true, attempt: { ...recent, result: 'skipped', reason: 'waiting_for_stable', fromVersion: 'v1.2.0-nightly.3' } }, now)).toBe('ok');
  });
});
describe('automatic updates tile', () => {
  it.each(['rollback_failed', 'signature_invalid', 'digest_mismatch', 'manifest_invalid', 'migration_in_patch'] as const)('retains stale errors and formats the last time in the gym zone: %s', async reason => {
    const f = await fixture();
    await f.attempts.record(f.gymId, attempt({ result: reason === 'rollback_failed' ? 'failed' : 'skipped', reason, toVersion: 'v1.2.4' }));
    const original = await f.tile();
    f.clock.advance(51 * 3_600_000);
    const stale = await f.tile();
    expect(stale.status).toBe('error');
    expect(stale.message).toContain(original.message);
    expect(stale.message).toContain('Nov 4, 2026, 3:05 AM');
    expect(stale.message).not.toContain('2026-11-03T');
  });
  it('warns about a missing timer only after the first-seen grace period, and names the updater container when sidecar', async () => {
    const f = await fixture();
    expect((await f.tile()).status).toBe('not_configured');
    f.clock.advance(51 * 3_600_000);
    expect(await f.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining('systemctl status plaingym-update.timer') });
    const state = await createAutoUpdateStateReader({ scope: db.forGym })(f.gymId, f.clock);
    expect(patchHoldReason(state, f.clock.now(), () => false)).toContain('update by hand');
    expect(patchHoldReason(state, f.clock.now(), () => false, 'sidecar')).toContain("project's updater container is running");
    const sidecarTile = await createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { UPDATER: 'sidecar' } })
      .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    expect(sidecarTile).toMatchObject({ status: 'warning', message: expect.stringContaining("project's updater container is running") });
    expect(sidecarTile.message).not.toContain('systemctl');
    // A stale attempt also switches between timer and updater container in both languages.
    await f.attempts.record(f.gymId, attempt({ attemptedAt: '2026-11-01T00:00:00Z' }));
    const ptSidecar = await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () =>
      createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { UPDATER: 'sidecar' } })
        .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock }));
    expect(ptSidecar.message).toContain('contêiner de atualização do projeto está rodando');
    expect(ptSidecar.message).not.toContain('systemctl');
  });
  // Each message that names a step on the server, in both updater modes: the installer's text stays, and the updater
  // container's names Update now, the container's command or the NAS guide's step instead.
  const command = 'docker compose exec updater plaingym-updater patch --now', nasGuide = "the NAS guide's Updates section";
  const skipped = (reason: AutoUpdateAttempt['reason'], more: Partial<AutoUpdateAttempt> = {}) => attempt({ result: 'skipped', reason, toVersion: 'v1.2.4', ...more });
  const rolledBack = (failures: number) => attempt({ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', failures });
  const now = new Date('2026-11-03T17:00:00Z');
  const stepTexts: [string, AutoUpdateAttempt | null, string, string][] = [
    ['tile.neverRun', null, 'Installs set up with the installer check for patch releases each night.', 'The updater container checks each hour and installs in the nightly window.'],
    ['held.twice', rolledBack(2), 'sudo ./update.sh --patch --now', command],
    ['held.times', rolledBack(3), 'sudo ./update.sh --patch --now', command],
    ['reason.repeated_failure', skipped('repeated_failure', { failures: 2 }), 'sudo ./update.sh --patch --now', command],
    ['reason.migrations_changed', skipped('migrations_changed'), 'Install it by hand with update.sh', 'When it offers nothing, install it by hand'],
    ['reason.no_signing_key', skipped('no_signing_key', { toVersion: null }), 'Re-run install.sh', nasGuide],
    ['reason.no_prerelease_key', skipped('no_prerelease_key', { toVersion: null }), 'as the updating guide describes', nasGuide],
    ['reason.rollback_floor_above', skipped('rollback_floor_above'), 'install it by hand with update.sh', nasGuide],
    ['tile.waitingForStable', skipped('waiting_for_stable', { toVersion: null, fromVersion: 'v1.2.0-nightly.3' }), 'by hand with update.sh when it ships', nasGuide],
  ];
  it.each(stepTexts)('words %s for each way updates are installed', (key, recorded, host, sidecar) => {
    const text = (updater: 'host' | 'sidecar') => describeAttempt(true, recorded, now, {}, updater).message;
    expect(text('host'), key).toContain(host);
    expect(text('sidecar'), key).toContain(sidecar);
    expect(text('sidecar'), key).not.toMatch(/update\.sh|install\.sh|installer|updating guide/);
  });
  it('words the by-hand step, and Update now\'s refusal, for the updater container', async () => {
    const off: AutoUpdateState = { enabled: false, attempt: null };
    expect(patchHoldReason(off, now, () => false, 'host')).toContain('update by hand as the updating guide describes');
    // Update now is the step, except where it offers another version than the held one.
    expect(patchHoldReason(off, now, () => false, 'sidecar')).toContain('use Update now in Settings → Updates');
    expect(patchHoldReason(off, now, () => false, 'sidecar', undefined, true)).toContain('update by hand as ' + nasGuide);
    const quiet = { enabled: true, attempt: attempt({ attemptedAt: at('2026-11-01T00:00:00Z') }) };
    expect(patchHoldReason(quiet, now, () => false, 'sidecar')).toContain('update by hand as ' + nasGuide);
    const refusedNow: AutoUpdateState = { enabled: true, attempt: skipped('rollback_floor_above'),
      lastRequest: { version: '1.2.4', requestedBy: uuidv7(), requestedByName: 'Sam', requestedAt: at('2026-11-03T15:00:00Z'), attemptedAt: at('2026-11-03T16:05:00Z'), result: 'failed' } };
    const asked = (updater: 'host' | 'sidecar') => describeAttempt(true, refusedNow.attempt, now, refusedNow, updater).message;
    expect(asked('host')).toContain('by hand with update.sh');
    expect(asked('sidecar')).toContain('then ask again from Settings → Updates');
    expect(asked('sidecar')).toContain(nasGuide);
    expect(asked('sidecar')).not.toContain('update.sh');
    // Every sidecar text has its Portuguese, and the tile reads it.
    const f = await fixture();
    const portuguese = () => withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () =>
      createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { UPDATER: 'sidecar' } })
        .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock }));
    expect((await portuguese()).message).toBe(portugueseMessages['tile.sidecar.neverRun']);
    const sidecarKeys = Object.keys(messages).filter(key => key.includes('.sidecar.'));
    expect(sidecarKeys).toHaveLength(22);
    for (const key of sidecarKeys) expect(portugueseMessages, key).toHaveProperty([key]);
  });
  it.each([
    ['stable', 'host', 'Version v1.2.3 is the newest patch release.', 'Installs set up with the installer check for patch releases each night.'],
    ['stable', 'sidecar', 'Version v1.2.3 is the newest patch release.', 'The updater container checks each hour'],
    ['nightly', 'host', 'Version v1.2.3 is the newest release of its major version on the nightly channel.', 'Installs set up with the installer check for new releases on the nightly channel each night.'],
    ['nightly', 'sidecar', 'Version v1.2.3 is the newest release of its major version on the nightly channel.', 'The updater container checks each hour'],
  ] as const)('words the never-run and up-to-date tiles on the %s channel with a %s updater', async (channel, updater, upToDate, neverRun) => {
    const f = await fixture();
    const provider = createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single',
      env: { APP_VERSION: '1.2.3', UPDATE_CHANNEL: channel, UPDATER: updater } });
    const tile = () => provider.read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    expect((await tile()).message).toContain(neverRun);
    await f.attempts.record(f.gymId, attempt({}));
    expect(await tile()).toMatchObject({ status: 'healthy', message: upToDate });
    const translated = await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, tile);
    const key = channel === 'nightly' ? 'tile.upToDateNightly' : 'tile.upToDate';
    expect(translated.message).toBe(portugueseMessages[key].replace('{version}', 'v1.2.3'));
  });
  it('waits for two distinct consecutive transient skips, resetting after a good check', async () => {
    const f = await fixture(), read = createAutoUpdateStateReader({ scope: db.forGym });
    const skipped = attempt({ result: 'skipped', reason: 'pull_failed', toVersion: 'v1.2.5' });
    await f.attempts.record(f.gymId, skipped);
    await f.attempts.record(f.gymId, skipped);
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => false)).toBeNull();
    f.clock.advance(3_600_000);
    await f.attempts.record(f.gymId, { ...skipped, attemptedAt: f.clock.now().toISOString(), reason: 'snapshot_failed' });
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => false)).toContain('backup before the update failed');
    f.clock.advance(3_600_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString() }));
    f.clock.advance(3_600_000);
    await f.attempts.record(f.gymId, { ...skipped, attemptedAt: f.clock.now().toISOString() });
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => false)).toBeNull();
  });
  it('shares one state read between the two tiles and reads again on another request', async () => {
    const f = await fixture();
    let reads = 0;
    const state = createRequestAutoUpdateStateReader(async () => { reads++; return { enabled: true, attempt: null }; });
    const automatic = createAutoUpdateHealthProvider({ state, tenancy: 'single' });
    // The production defaults share requestAutoUpdateState; injection lets this check count reads.
    const update = createUpdateAvailableProvider({ env: { APP_VERSION: '1.2.3' },
      check: { latest: async () => ({ version: '1.2.4', url: 'https://github.com/plaingym/plaingym/releases/tag/v1.2.4', checkedAt: f.clock.now() }) }, state });
    const service = createHealthService([automatic, update]);
    await service.get({ gymId: f.gymId, clock: f.clock, roles: ['owner'] });
    expect(reads).toBe(1);
    await service.get({ gymId: f.gymId, clock: f.clock, roles: ['owner'] });
    expect(reads).toBe(2);
  });
  it('reads not set up before the first nightly check, and off when the owner turned it off', async () => {
    const f = await fixture();
    expect(await f.tile()).toMatchObject({ status: 'not_configured', message: expect.stringContaining('No nightly update check has run yet'),
      details: { enabled: true, lastAttemptAt: null, result: 'never_run', fromVersion: null, toVersion: null } });
    await f.turn(false);
    expect(await f.tile()).toMatchObject({ status: 'not_configured', message: expect.stringContaining('off'), details: { enabled: false } });
    await f.attempts.record(f.gymId, attempt({ result: 'skipped', reason: 'disabled' }));
    expect(await f.tile()).toMatchObject({ status: 'not_configured', details: { enabled: false, result: 'skipped' } });
    // Turned back on: the next night's check simply hasn't run yet.
    await f.turn(true);
    expect(await f.tile()).toMatchObject({ status: 'not_configured', message: expect.stringContaining('next check runs tonight') });
  });
  it.each([
    [{}, 'healthy', 'Version v1.2.3 is the newest patch release.'],
    [{ result: 'updated', toVersion: 'v1.2.4' }, 'healthy', 'Updated from v1.2.3 to v1.2.4.'],
    [{ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4' }, 'warning', 'Version v1.2.4 was rolled back and v1.2.3 is running again. The new version failed its health check.'],
    [{ result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4' }, 'error', 'The update to v1.2.4 failed.'],
    [{ result: 'skipped', reason: 'backups_not_configured' }, 'warning', 'No update was installed. Backups aren\'t set up'],
    [{ result: 'skipped', reason: 'snapshot_failed', toVersion: 'v1.2.4' }, 'warning', 'Version v1.2.4 was not installed. The backup before the update failed.'],
    [{ result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.4' }, 'error', 'signature didn\'t verify'],
    [{ result: 'skipped', reason: 'digest_mismatch', toVersion: 'v1.2.4' }, 'error', 'doesn\'t match the signed release manifest'],
    [{ result: 'skipped', reason: 'migration_in_patch', toVersion: 'v1.2.4' }, 'error', 'changes the database'],
    // Neither refuses the manifest itself: a later night or a fixed server can still install the release.
    [{ result: 'skipped', reason: 'rollback_floor_above', toVersion: 'v1.2.4' }, 'warning', 'Version v1.2.4 was not installed. The release\'s signed rollback floor is above the running version'],
    [{ result: 'skipped', reason: 'release_key_copy_failed', toVersion: 'v1.2.4' }, 'warning', 'Version v1.2.4 was not installed. The server\'s release signing key couldn\'t be kept'],
    [{ result: 'skipped', reason: 'waiting_for_stable', fromVersion: 'v1.2.0-nightly.3' }, 'healthy',
      'Waiting for the next stable minor release: this server left the nightly channel while running v1.2.0-nightly.3. Install that release by hand with update.sh when it ships.'],
  ] as const)('shows %o as %s', async (fields, status, text) => {
    const f = await fixture(), recorded = attempt(fields as Partial<AutoUpdateAttempt>);
    await f.attempts.record(f.gymId, recorded);
    const tile = await f.tile();
    expect(tile).toMatchObject({ status, details: { enabled: true, lastAttemptAt: '2026-11-03T16:05:00.000Z', result: recorded.result } });
    expect(tile.message).toContain(text);
  });
  it('keeps the last update beside later checks, however many came after it', async () => {
    const f = await fixture();
    await f.attempts.record(f.gymId, attempt({ result: 'updated', toVersion: 'v1.2.4' }));
    expect((await f.tile()).message).toBe('Updated from v1.2.3 to v1.2.4.');
    for (let night = 1; night <= 7; night++) {
      f.clock.advance(86_400_000);
      await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString(), fromVersion: 'v1.2.4' }));
    }
    expect(await f.tile()).toMatchObject({ status: 'healthy', details: { result: 'up_to_date', fromVersion: 'v1.2.4', toVersion: null },
      message: 'Version v1.2.4 is the newest patch release. Last update: v1.2.3 → v1.2.4 on Nov 4, 2026, 3:05 AM.' });
    f.clock.advance(3_600_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString(), result: 'rolled_back', reason: 'startup_failed', fromVersion: 'v1.2.4', toVersion: 'v1.2.5', failures: 1 }));
    f.clock.advance(3_600_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString(), result: 'skipped', reason: 'disabled', fromVersion: 'v1.2.4' }));
    await f.turn(false);
    expect((await f.tile()).message).toBe('Automatic patch updates are off. Turn them on in Settings → Updates. Last update attempt: v1.2.5 was rolled back on Nov 11, 2026, 4:30 AM.');
  });
  it('says how long the site was down after a failed rollback, and when a release stops being retried', async () => {
    const f = await fixture();
    const failed = attempt({ attemptedAt: at('2026-11-03T15:05:00Z'), result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4', failures: 1 });
    await f.attempts.record(f.gymId, failed);
    expect(await f.tile()).toMatchObject({ status: 'error', message: expect.stringContaining('The next nightly check tries it once more') });
    // The host records the recovery in a later command: rows written in the same millisecond have no defined order.
    f.clock.advance(60_000);
    await f.attempts.record(f.gymId, attempt({ result: 'rolled_back', reason: 'rollback_failed', toVersion: 'v1.2.4', failures: 1, downAt: at('2026-11-03T15:02:00Z') }));
    expect(await f.tile()).toMatchObject({ status: 'warning', details: { result: 'rolled_back', fromVersion: 'v1.2.3', toVersion: 'v1.2.4' },
      message: 'The update to v1.2.4 and its rollback failed, so the site was down from Nov 4, 2026, 2:02 AM until Nov 4, 2026, 3:05 AM, when the hourly check started v1.2.3 again.'
        + ' The next nightly check tries it once more, unless a newer patch release is out by then.' });
    const read = createAutoUpdateStateReader({ scope: db.forGym });
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => false)).toContain('the site was down until the hourly check started the previous version again');
    f.clock.advance(86_400_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString(), result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', failures: 2 }));
    expect((await f.tile()).message).toContain('Version v1.2.4 failed twice, so automatic updates will wait for a newer patch release. To try it again, run sudo ./update.sh --patch --now');
    f.clock.advance(86_400_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString(), result: 'skipped', reason: 'repeated_failure', toVersion: 'v1.2.4', failures: 2 }));
    expect(await f.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining('Version v1.2.4 was not installed. It failed each of the 2 times it was tried') });
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => false)).toContain('wait for a newer patch release');
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => true)).toBeNull();
  });
  it('leads with a rollback when the same nightly run then reports a newer version it refused', async () => {
    const f = await fixture(), read = createAutoUpdateStateReader({ scope: db.forGym });
    const refusal = attempt({ attemptedAt: at('2026-11-03T16:05:01Z'), result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.5' });
    const refused = 'Version v1.2.5 was not installed. The release manifest\'s signature didn\'t verify, so the release wasn\'t installed.';
    await f.attempts.record(f.gymId, attempt({ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', failures: 1 }));
    f.clock.advance(1_000);
    await f.attempts.record(f.gymId, refusal);
    // The details describe the rollback the message leads with, not the refusal reported a second later.
    expect(await f.tile()).toMatchObject({ status: 'error',
      details: { enabled: true, lastAttemptAt: '2026-11-03T16:05:00.000Z', result: 'rolled_back', fromVersion: 'v1.2.3', toVersion: 'v1.2.4' },
      message: 'Version v1.2.4 was rolled back and v1.2.3 is running again. The new version failed its health check.'
        + ' The next nightly check tries it once more, unless a newer patch release is out by then. ' + refused });
    // The banner explains the newer release, which tonight's check would try.
    expect(patchHoldReason(await read(f.gymId, f.clock), f.clock.now(), () => false)).toContain('Do not install this release by hand');
    // The next night's refusal stands alone, and the rollback shows as the last change.
    f.clock.advance(86_400_000);
    await f.attempts.record(f.gymId, { ...refusal, attemptedAt: at('2026-11-04T16:05:00Z') });
    expect(await f.tile()).toMatchObject({ message: refused + ' Last update attempt: v1.2.4 was rolled back on Nov 4, 2026, 3:05 AM.',
      details: { lastAttemptAt: '2026-11-04T16:05:00.000Z', result: 'skipped', fromVersion: 'v1.2.3', toVersion: 'v1.2.5' } });
  });
  it('names a version once when a run by hand minutes later refuses it again', async () => {
    const f = await fixture();
    const refusal = attempt({ result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.5' });
    await f.attempts.record(f.gymId, refusal);
    f.clock.advance(180_000);
    await f.attempts.record(f.gymId, { ...refusal, attemptedAt: at('2026-11-03T16:08:00Z') });
    expect((await f.tile()).message).toBe('Version v1.2.5 was not installed. The release manifest\'s signature didn\'t verify, so the release wasn\'t installed.');
  });
  it('groups a run by its stamps, however late the app records the refusals', async () => {
    const f = await fixture();
    await f.attempts.record(f.gymId, attempt({ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', failures: 1 }));
    // A slow app takes the refusal six minutes later; the host stamped it a second after the rollback.
    f.clock.advance(360_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: at('2026-11-03T16:05:01Z'), result: 'skipped', reason: 'signature_invalid', toVersion: 'v1.2.5' }));
    const tile = await f.tile();
    expect(tile.status).toBe('error');
    expect(tile.message).toMatch(/^Version v1\.2\.4 was rolled back and v1\.2\.3 is running again\. The new version failed its health check\. .+ Version v1\.2\.5 was not installed\./);
    expect(tile.message).not.toContain('Last');
  });
  it('leads with a release held after repeated failures, and keeps an update apart from the refusals after it', async () => {
    const f = await fixture();
    await f.attempts.record(f.gymId, attempt({ result: 'skipped', reason: 'repeated_failure', toVersion: 'v1.2.4', failures: 2 }));
    f.clock.advance(1_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: at('2026-11-03T16:05:01Z'), result: 'skipped', reason: 'manifest_invalid', toVersion: 'v1.2.5' }));
    expect(await f.tile()).toMatchObject({ status: 'error', details: { lastAttemptAt: '2026-11-03T16:05:00.000Z', result: 'skipped', toVersion: 'v1.2.4' },
      message: 'Version v1.2.4 was not installed. It failed each of the 2 times it was tried, so automatic updates wait for a newer patch release.'
      + ' To try it again, run sudo ./update.sh --patch --now in the install directory on the server. Version v1.2.5 was not installed. The release manifest isn\'t valid, so it wasn\'t used.' });
    // After an update, the refusals name the new version as the running one: the update is the last change beside them.
    f.clock.advance(86_400_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: at('2026-11-04T16:05:00Z'), result: 'updated', toVersion: 'v1.2.4' }));
    f.clock.advance(1_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: at('2026-11-04T16:05:01Z'), result: 'skipped', reason: 'signature_invalid', fromVersion: 'v1.2.4', toVersion: 'v1.2.5' }));
    expect((await f.tile()).message).toBe('Version v1.2.5 was not installed. The release manifest\'s signature didn\'t verify, so the release wasn\'t installed.'
      + ' Last update: v1.2.3 → v1.2.4 on Nov 5, 2026, 3:05 AM.');
  });
  it('ignores the attempts of the server a restored backup came from', async () => {
    const f = await fixture();
    await f.tile();
    await f.attempts.record(f.gymId, attempt({ result: 'skipped', reason: 'rolled_back_version', fromVersion: 'v1.2.3', toVersion: 'v1.2.4' }));
    await f.attempts.record(f.gymId, attempt({ attemptedAt: at('2026-11-03T15:00:00Z'), result: 'updated', fromVersion: 'v1.2.2', toVersion: 'v1.2.3' }));
    f.clock.advance(60 * 3_600_000);
    await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'restore.completed', targetType: 'gym', targetId: f.gymId, occurredAt: f.clock.now() }));
    // The restored first observation is older than the grace period: the grace starts again at the restore.
    expect(await f.tile()).toMatchObject({ status: 'not_configured', details: { result: 'never_run' }, message: expect.stringContaining('No nightly update check has run yet') });
    expect((await f.tile()).message).not.toContain('Last update');
    f.clock.advance(3_600_000);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString(), fromVersion: 'v1.2.4' }));
    expect(await f.tile()).toMatchObject({ status: 'healthy', message: 'Version v1.2.4 is the newest patch release.' });
    f.clock.advance(51 * 3_600_000);
    expect((await f.tile()).status).toBe('warning');
  });
  it('warns when no nightly check has been reported for two days', async () => {
    const f = await fixture();
    await f.attempts.record(f.gymId, attempt({}));
    f.clock.advance(49 * 3_600_000);
    expect(await f.tile()).toMatchObject({ status: 'healthy' });
    f.clock.advance(2 * 3_600_000);
    expect(await f.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining('systemctl status plaingym-update.timer') });
  });
  it('shows nothing of another gym\'s attempts', async () => {
    const a = await fixture(), b = await fixture();
    await a.attempts.record(a.gymId, attempt({ result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4' }));
    expect(await b.tile()).toMatchObject({ status: 'not_configured', details: { result: 'never_run' } });
    expect(await b.attempts.latest(b.gymId)).toBeNull();
    // A scope that resolves gym B can't read gym A's attempts under row-level security.
    const asGymB = ((_gymId: string, fn: Parameters<typeof db.forGym>[1]) => db.forGym(b.gymId, fn)) as typeof db.forGym;
    expect(await createAutoUpdateAttempts({ scope: asGymB, clock: a.clock }).latest(a.gymId)).toBeNull();
  });
  it('reads not set up on an install that serves several gyms, and is hidden from staff below managers', async () => {
    const f = await fixture();
    const multi = createAutoUpdateHealthProvider({ scope: db.forGym, tenancy: 'multi' });
    expect(await multi.read({ gymId: f.gymId, roles: ['owner'], clock: f.clock })).toMatchObject({ status: 'not_configured', details: null });
    const service = createHealthService([createAutoUpdateHealthProvider({ scope: db.forGym, tenancy: 'single' })]);
    const tiles = (await service.get({ gymId: f.gymId, roles: ['admin'], clock: f.clock })).data.tiles;
    expect(tiles.find((tile) => tile.id === 'automatic_updates')).toMatchObject({ status: 'not_configured', details: { result: 'never_run' } });
    await expect(service.get({ gymId: f.gymId, roles: ['coach'], clock: f.clock })).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('gym-app auto-update', () => {
  it('prints the switch, the backup state and the gym timezone for the host updater', async () => {
    const f = await fixture(), out = f.io();
    expect(await f.command().run(['check'], out.io)).toBe(0);
    expect(out.out.join('\n').split('\n')).toEqual(['restore=false', 'setup=true', 'enabled=true', 'backups=true', 'timezone=Australia/Sydney', 'window_start=2']);
    await f.turn(false);
    const off = f.io();
    expect(await f.command({ backups: async () => false }).run(['check'], off.io)).toBe(0);
    expect(off.out.join('\n').split('\n')).toEqual(['restore=false', 'setup=true', 'enabled=false', 'backups=false', 'timezone=Australia/Sydney', 'window_start=2']);
  });
  it('keeps when the updater asked, and Health warns once its container has not asked for a day', async () => {
    const f = await fixture();
    const tile = (updater: string, uptimeMs = checkInGraceMs) => createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single',
      env: { APP_VERSION: '1.2.3', UPDATER: updater }, uptimeMs: () => uptimeMs }).read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    const check = async (options: Parameters<typeof f.command>[0] = {}) => { const out = f.io(); return { status: await f.command(options).run(['check'], out.io), ...out }; };
    const asked = f.clock.now().toISOString(), answer = await check();
    expect(await f.settings.lastCheckIn(f.gymId)).toBe(asked);
    // A restore in progress is answered before the database is read, so nothing is kept.
    f.clock.advance(3_600_000);
    await check({ restoring: async () => true });
    expect(await f.settings.lastCheckIn(f.gymId)).toBe(asked);
    // A failure to keep the time leaves the answer and the exit as they are.
    const failing = { ...f.settings, recordCheckIn: async () => { throw new Error('database unavailable'); } };
    expect(await check({ settings: failing })).toMatchObject({ status: 0, out: answer.out, err: [] });
    expect(await f.settings.lastCheckIn(f.gymId)).toBe(asked);
    // A save stuck behind another session's lock on the gym (here, a new row that refers to it) is given up, so the updater never waits on it.
    let locked!: () => void, release!: () => void;
    const held = new Promise<void>((resolve) => { locked = resolve; }), released = new Promise<void>((resolve) => { release = resolve; });
    const holder = db.forGym(f.gymId, async (tx) => {
      await writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'test.lock_held', targetType: 'gym', targetId: f.gymId, occurredAt: f.clock.now() });
      locked();
      await released;
    });
    try {
      await Promise.race([held, holder]);
      expect(await check()).toMatchObject({ status: 0, out: answer.out, err: [] });
    } finally { release(); await holder; }
    expect(await f.settings.lastCheckIn(f.gymId)).toBe(asked);
    await f.attempts.record(f.gymId, attempt({ attemptedAt: asked }));
    f.clock.advance(22 * 3_600_000);
    expect((await tile('sidecar')).status).toBe('healthy');
    f.clock.advance(2 * 3_600_000);
    expect(await tile('sidecar')).toMatchObject({ status: 'warning', message: expect.stringContaining('hasn\'t checked in since Nov 4, 2026, 3:30 AM') });
    expect((await tile('host')).status).toBe('healthy');
    // Back from a day off, the app gives the container ten minutes to ask before it warns.
    expect((await tile('sidecar', checkInGraceMs - 1)).status).toBe('healthy');
    await check();
    expect((await tile('sidecar')).status).toBe('healthy');
  });
  it('counts the day from the latest of the check-in (or the first observation), the latest report and a restore', async () => {
    const f = await fixture(), read = async () => (await createAutoUpdateStateReader({ scope: db.forGym, settings: f.settings })(f.gymId, f.clock)).lastCheckIn;
    const first = f.clock.now().toISOString();
    expect(await read()).toBe(first);
    // An app just updated to a version that keeps the time: the attempt that installed it stands in.
    f.clock.advance(3_600_000);
    const reported = f.clock.now().toISOString();
    await f.attempts.record(f.gymId, attempt({ attemptedAt: reported }));
    expect(await read()).toBe(reported);
    // A restored backup brings the old server's time along: the day starts at the restore.
    await f.settings.recordCheckIn(f.gymId);
    f.clock.advance(30 * 3_600_000);
    expect(await read()).toBe(reported);
    // An app back from a version that doesn't keep the time: the attempt is newer than the time kept before.
    const updated = f.clock.now().toISOString();
    await f.attempts.record(f.gymId, attempt({ attemptedAt: updated }));
    expect(await read()).toBe(updated);
    f.clock.advance(3_600_000);
    const restored = f.clock.now().toISOString();
    await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'restore.completed', targetType: 'gym', targetId: f.gymId, occurredAt: f.clock.now() }));
    expect(await read()).toBe(restored);
  });
  it('prints an owner\'s pending update request last, and a record of an attempt at it finishes the request', async () => {
    const f = await fixture(), lines = async () => { const out = f.io(); expect(await f.command().run(['check'], out.io)).toBe(0); return out.out.join('\n').split('\n'); };
    expect((await lines()).some(line => line.startsWith('request='))).toBe(false);
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
    expect(await lines()).toEqual(['restore=false', 'setup=true', 'enabled=true', 'backups=true', 'timezone=Australia/Sydney', 'window_start=2', 'request=1.3.0']);
    // The nightly patch run's results don't touch it: another version, or a skip of the requested one.
    const record = async (...flags: string[]) => { const out = f.io(); expect(await f.command({ notify: async () => {} }).run(['record', ...flags], out.io), out.err.join()).toBe(0); };
    f.clock.advance(60_000);
    await record('--at', f.clock.now().toISOString(), '--result', 'updated', '--from', 'v1.2.3', '--to', 'v1.2.4');
    await record('--at', new Date(f.clock.now().getTime() + 1000).toISOString(), '--result', 'skipped', '--reason', 'signature_invalid', '--from', 'v1.2.4', '--to', 'v1.3.0');
    expect((await lines()).at(-1)).toBe('request=1.3.0');
    f.clock.advance(60_000);
    const attemptedAt = f.clock.now().toISOString();
    await record('--at', attemptedAt, '--result', 'updated', '--from', 'v1.2.4', '--to', 'v1.3.0');
    expect((await lines()).at(-1)).toBe('window_start=2');
    expect(await f.settings.request(f.gymId)).toMatchObject({ request: null, lastRequest: { version: '1.3.0', result: 'updated', attemptedAt } });
    // The tile names the request beside the update it led to; the asking user isn't on the gym's staff.
    expect((await f.tile()).message).toContain('Version 1.3.0 was requested with Update now by a removed staff member on');
  });
  it('ends the request as failed when Update now\'s own run refuses the version (--trigger request)', async () => {
    const f = await fixture();
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
    const run = async (...flags: string[]) => { const out = f.io(); return { status: await f.command({ notify: async () => {} }).run(['record', ...flags], out.io), err: out.err.join('\n') }; };
    f.clock.advance(60_000);
    const at = f.clock.now().toISOString(), skip = ['--at', at, '--result', 'skipped', '--reason', 'rollback_floor_above', '--from', 'v1.2.4', '--to', 'v1.3.0'];
    // Only `record` takes it, once, and only as `request`.
    for (const flags of [[...skip, '--trigger', 'nightly'], [...skip, '--trigger', 'request', '--trigger', 'request']]) {
      expect(await run(...flags)).toMatchObject({ status: 2, err: expect.stringContaining('--trigger request') });
    }
    const out = f.io();
    expect(await f.command({ notify: async () => {} }).run(['notice', ...skip, '--trigger', 'request'], out.io)).toBe(2);
    expect((await f.settings.request(f.gymId)).request).toMatchObject({ version: '1.3.0' });
    expect(await run(...skip, '--trigger', 'request', '--notice', 'deferred')).toEqual({ status: 0, err: '' });
    expect(await f.settings.request(f.gymId)).toMatchObject({ request: null, lastRequest: { version: '1.3.0', result: 'failed', attemptedAt: at } });
  });
  it('shows a pending update request on the tile, with no change to the status', async () => {
    const f = await fixture();
    await f.attempts.record(f.gymId, attempt({}));
    const before = await f.tile();
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'owner' });
    await factory('staffProfiles', f.gymId, { userId: f.user.id, displayName: 'Ana Owner' });
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
    const after = await f.tile();
    expect(after.status).toBe(before.status);
    expect(after.message).toBe(before.message + ' Update now: version 1.3.0 was requested by Ana Owner on Nov 4, 2026, 3:30 AM. The updater installs it at its next check.');
    expect((await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => f.tile())).message)
      .toContain('Atualizar agora: a versão 1.3.0 foi solicitada por Ana Owner em ');
    // Off the gym's staff, the asker reads as removed; the request itself is unchanged.
    await db.forGym(f.gymId, tx => tx.delete(staffRoles).where(eq(staffRoles.userId, f.user.id)));
    expect((await f.tile()).message).toContain('Update now: version 1.3.0 was requested by a removed staff member on Nov 4, 2026, 3:30 AM.');
    // Once a later attempt leads the tile, a finished request isn't named any more.
    await f.settings.finishRequest(f.gymId, { result: 'failed', toVersion: 'v1.3.0', attemptedAt: '2026-11-03T16:40:00Z' });
    expect((await f.tile()).message).toBe(before.message);
  });
  it('stops naming a request to the updater once it is a day old, and Health says it lapsed until it is asked again', async () => {
    const f = await fixture(), owner = { gymId: f.gymId, actor: { kind: 'user' as const, userId: f.user.id } };
    const requested = async () => { const out = f.io(); expect(await f.command().run(['check'], out.io)).toBe(0); return out.out.join('\n').split('\n').find(line => line.startsWith('request=')); };
    await f.settings.requestUpdate(owner, { version: '1.3.0', revision: 1 });
    f.clock.advance(24 * 3_600_000 - 1);
    expect(await requested()).toBe('request=1.3.0');
    expect((await f.tile()).message).toContain('The updater installs it at its next check.');
    f.clock.advance(1);
    expect(await requested()).toBeUndefined();
    f.clock.advance(3_600_000);
    expect(await requested()).toBeUndefined();
    await f.attempts.record(f.gymId, attempt({ attemptedAt: f.clock.now().toISOString() }));
    const updaterTile = () => createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { APP_VERSION: '1.2.3', UPDATER: 'sidecar' } })
      .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    const lapsed = await updaterTile();
    expect(lapsed.status).toBe('healthy');
    expect(lapsed.message).toContain('the request for version 1.3.0 by a removed staff member on Nov 4, 2026, 3:30 AM lapsed');
    expect(lapsed.message).not.toContain('at its next check');
    // A server without the updater container offers no Update now to ask with again.
    expect((await f.tile()).message).not.toContain('lapsed');
    // Asking again starts a new day.
    await f.settings.requestUpdate(owner, { version: '1.3.0', revision: 2 });
    expect(await requested()).toBe('request=1.3.0');
    expect((await updaterTile()).message).not.toContain('lapsed');
    // A lapsed request the server reached some other way still ends as updated.
    f.clock.advance(25 * 3_600_000);
    const out = f.io();
    expect(await f.command({ env: { TENANCY: 'single', APP_ENCRYPTION_KEY: '07'.repeat(32), APP_VERSION: '1.3.0' } }).run(['check'], out.io)).toBe(0);
    expect(await f.settings.request(f.gymId)).toMatchObject({ request: null, lastRequest: { version: '1.3.0', result: 'updated' } });
  });
  it('keeps what the updater container says about the project folder, which Health warns about', async () => {
    const f = await fixture();
    const check = async (...args: string[]) => { const out = f.io(); return { status: await f.command().run(['check', ...args], out.io), out: out.out, err: out.err }; };
    const tile = (updater: string) => createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { APP_VERSION: '1.2.3', UPDATER: updater } })
      .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    await f.attempts.record(f.gymId, attempt({}));
    const plain = await check('--folder', 'closed');
    expect((await tile('sidecar')).status).toBe('healthy');
    // Said within the half hour the check-in time is kept: a change is stored at once, and the answer is the same.
    expect(await check('--folder', 'loose')).toEqual(plain);
    expect(await tile('sidecar')).toMatchObject({ status: 'warning', message: expect.stringContaining('may be able to change the project folder') });
    expect((await tile('host')).status).toBe('healthy');
    // It shows with automatic updates off too, and a check that says nothing about the folder leaves it.
    await f.turn(false);
    await check();
    expect((await tile('sidecar')).status).toBe('warning');
    await f.turn(true);
    await check('--folder', 'closed');
    expect((await tile('sidecar')).status).toBe('healthy');
    for (const args of [['--folder'], ['--folder', 'open'], ['--mode', 'loose'], ['--folder', 'loose', 'now'], ['--folder', 'loose', '--folder', 'closed'],
      ['--updater'], ['--updater', 'latest'], ['--updater', 'v1.2.3', '--updater', 'v1.2.3']])
      expect(await check(...args), args.join(' ')).toMatchObject({ status: 2, out: [] });
  });
  it('warns while the updater container stays on an older release than the app, once its move had time to follow', async () => {
    const f = await fixture(), env = { TENANCY: 'single', APP_ENCRYPTION_KEY: '07'.repeat(32), APP_VERSION: '1.2.5' };
    const check = async (...args: string[]) => { const out = f.io(); expect(await f.command({ env }).run(['check', ...args], out.io)).toBe(0); return out.out; };
    const tile = (updater = 'sidecar', APP_VERSION = '1.2.5') => createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { APP_VERSION, UPDATER: updater } })
      .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    await f.attempts.record(f.gymId, attempt({}));
    const plain = await check('--folder', 'closed', '--updater', 'v1.2.5');
    expect((await tile()).status).toBe('healthy');
    // Right after an update the updater before the move still asks: nothing is said for the first hour.
    expect(await check('--folder', 'closed', '--updater', 'v1.2.3')).toEqual(plain);
    f.clock.advance(3_600_000);
    await check('--folder', 'closed', '--updater', 'v1.2.3');
    expect((await tile()).status).toBe('healthy');
    f.clock.advance(1);
    const behind = await tile();
    expect(behind).toMatchObject({ status: 'warning', message: expect.stringContaining('The updater container is still from 1.2.3, older than the installed 1.2.5') });
    expect((await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => tile())).message).toContain('O contêiner de atualização ainda é da versão 1.2.3');
    // Not on a server with its own timer, nor once the app went back to that release. It shows with updates off too.
    expect((await tile('host')).status).toBe('healthy');
    expect((await tile('sidecar', '1.2.3')).status).toBe('healthy');
    await f.turn(false);
    // A check that doesn't name the updater's release leaves what is stored.
    await check('--folder', 'closed');
    expect((await tile()).status).toBe('warning');
    await f.turn(true);
    // The moved updater's first check clears it at once; one newer than the app is fine.
    await check('--updater', 'v1.2.5');
    expect((await tile()).status).toBe('healthy');
    await check('--updater', 'v1.3.0');
    f.clock.advance(7_200_000);
    expect((await tile()).status).toBe('healthy');
  });
  it('leaves out a request the app already runs or has passed, off the tile too, and ends it as updated', async () => {
    const f = await fixture(), env = { TENANCY: 'single', APP_ENCRYPTION_KEY: '07'.repeat(32) };
    await f.attempts.record(f.gymId, attempt({}));
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
    const tileOn = async (APP_VERSION: string) => healthTileSchema.parse(await createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings,
      tenancy: 'single', env: { APP_VERSION } }).read({ gymId: f.gymId, roles: ['owner'], clock: f.clock }));
    const lines = async (APP_VERSION: string) => {
      const out = f.io();
      expect(await f.command({ env: { ...env, APP_VERSION } }).run(['check'], out.io)).toBe(0);
      return out.out.join('\n').split('\n');
    };
    // Still older, or a build that compares with nothing: the request stands.
    expect((await lines('1.2.9')).at(-1)).toBe('request=1.3.0');
    expect((await lines('1.3.0+0.gabc1234')).at(-1)).toBe('request=1.3.0');
    expect((await tileOn('1.2.9')).message).toContain('Update now: version 1.3.0 was requested');
    // The server got there another way (a by-hand update, a restore, a newer nightly patch): nothing to ask for.
    expect((await tileOn('1.3.0')).message).not.toContain('Update now');
    f.clock.advance(60_000);
    expect(await lines('1.3.1')).toEqual(['restore=false', 'setup=true', 'enabled=true', 'backups=true', 'timezone=Australia/Sydney', 'window_start=2']);
    expect(await f.settings.request(f.gymId)).toMatchObject({ request: null,
      lastRequest: { version: '1.3.0', result: 'updated', attemptedAt: f.clock.now().toISOString() } });
    // A save that fails leaves the answer as it is.
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.2', revision: (await f.settings.request(f.gymId)).revision });
    const failing = { ...f.settings, settleRequest: async () => { throw new Error('database unavailable'); } };
    const out = f.io();
    expect(await f.command({ env: { ...env, APP_VERSION: '1.3.2' }, settings: failing }).run(['check'], out.io)).toBe(0);
    expect(out.out.join('\n').split('\n').at(-1)).toBe('window_start=2');
  });
  it('ends without a failure a request Update now refuses because the server already passed it', async () => {
    const f = await fixture();
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
    f.clock.advance(60_000);
    const at = f.clock.now().toISOString(), out = f.io();
    // A nightly run installed 1.3.1 after Update now's run read the request.
    expect(await f.command({ notify: async () => {} }).run(['record', '--at', at, '--result', 'skipped', '--reason', 'not_offered', '--from', 'v1.3.1',
      '--to', 'v1.3.0', '--trigger', 'request'], out.io)).toBe(0);
    expect(await f.settings.request(f.gymId)).toMatchObject({ request: null, lastRequest: { version: '1.3.0', result: 'updated', attemptedAt: at } });
    const tile = await f.tile();
    expect(tile.status).toBe('healthy');
    expect(tile.message).toContain('Update now asked for version v1.3.0, but this server already runs v1.3.1, so there was nothing to install.');
    expect(tile.message).not.toContain('nothing was installed');
    expect(classifyAttempt({ enabled: true, attempt: attempt({ attemptedAt: at, result: 'skipped', reason: 'not_offered', fromVersion: 'v1.3.1', toVersion: 'v1.3.0' }) }, f.clock.now())).toBe('ok');
    // A version that isn't a newer release of the channel is still a refusal.
    expect(classifyAttempt({ enabled: true, attempt: attempt({ attemptedAt: at, result: 'skipped', reason: 'not_offered', fromVersion: 'v1.2.9', toVersion: 'v1.3.0-nightly.1' }) }, f.clock.now())).toBe('problem');
  });
  it.each(['pull_failed', 'rollback_floor_above', 'release_key_copy_failed', 'snapshot_failed', 'manifest_unavailable'] as const)('words %s for the run that reported it, in each language', async (reason) => {
    const f = await fixture();
    const record = async (...flags: string[]) => { const out = f.io(); expect(await f.command({ notify: async () => {} }).run(['record', ...flags], out.io), out.err.join()).toBe(0); };
    const skip = () => ['--at', f.clock.now().toISOString(), '--result', 'skipped', '--reason', reason, '--from', 'v1.2.9', '--to', 'v1.3.0'];
    const portuguese = () => withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => f.tile());
    const nightlyText = { en: messages[`reason.${reason}`], 'pt-BR': portugueseMessages[`reason.${reason}`] };
    const askAgain = { en: messages[`reason.updateNow.${reason}`], 'pt-BR': portugueseMessages[`reason.updateNow.${reason}`] };
    expect(askAgain.en).toMatch(/[Aa]sk (for it )?again from Settings → Updates\.$/);
    expect(askAgain['pt-BR']).toMatch(/[Pp]eça de novo em Configurações → Atualizações\.$/);
    // The nightly run: the next night tries again (or a later night, from a newer version).
    f.clock.advance(60_000);
    await record(...skip());
    expect((await f.tile()).message).toContain(nightlyText.en);
    expect((await portuguese()).message).toContain(nightlyText['pt-BR']);
    // Update now's run ended the owner's request: ask again, no nightly retry.
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
    f.clock.advance(60_000);
    await record(...skip(), '--trigger', 'request');
    expect(await f.settings.request(f.gymId)).toMatchObject({ request: null, lastRequest: { result: 'failed' } });
    const english = await f.tile(), translated = await portuguese();
    expect(english.message).toContain(askAgain.en);
    expect(english.message).not.toContain(nightlyText.en);
    expect(english.message).not.toMatch(/next nightly check|later night/);
    expect(translated.message).toContain(askAgain['pt-BR']);
    expect(translated.message).not.toContain(nightlyText['pt-BR']);
    // The hold reason the update banner gives says the same.
    const state = await createAutoUpdateStateReader({ scope: db.forGym, settings: f.settings })(f.gymId, f.clock);
    const hold = patchHoldReason({ ...state, previousAttempt: state.attempt }, f.clock.now(), () => false);
    expect(hold).toContain(askAgain.en);
    // Once the owner asks again, the neutral reason text is used while the new request is pending: the updater's next
    // check ends it, so the text of a reason that promises a nightly retry has its own wording without the promise.
    const pendingKey = `reason.pending.${reason}`, englishTexts: Record<string, string> = messages, portugueseTexts: Record<string, string> = portugueseMessages;
    const pendingText = { en: englishTexts[pendingKey] ?? nightlyText.en, 'pt-BR': portugueseTexts[pendingKey] ?? nightlyText['pt-BR'] };
    expect(pendingKey in messages).toBe(reason !== 'rollback_floor_above');
    await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: (await f.settings.request(f.gymId)).revision });
    const pendingEnglish = await f.tile(), pendingPortuguese = await portuguese();
    expect(pendingEnglish.message).toContain(pendingText.en);
    expect(pendingEnglish.message).not.toContain(askAgain.en);
    expect(pendingPortuguese.message).toContain(pendingText['pt-BR']);
    expect(pendingPortuguese.message).not.toContain(askAgain['pt-BR']);
    if (reason !== 'rollback_floor_above') {
      expect(pendingEnglish.message).not.toContain(nightlyText.en);
      expect(pendingEnglish.message).not.toMatch(/next nightly check tries again/i);
      expect(pendingPortuguese.message).not.toContain(nightlyText['pt-BR']);
    }
    const pendingState = await createAutoUpdateStateReader({ scope: db.forGym, settings: f.settings })(f.gymId, f.clock);
    expect(patchHoldReason({ ...pendingState, previousAttempt: pendingState.attempt }, f.clock.now(), () => false)).toContain(pendingText.en);
  });
  it('prints the window start hour the owner picked after the timezone', async () => {
    const f = await fixture(), out = f.io();
    await f.settings.update({ gymId: f.gymId, actor: { kind: 'system' } }, { enabled: true, windowStart: 21, revision: (await f.settings.get(f.gymId)).revision });
    expect(await f.command().run(['check'], out.io)).toBe(0);
    expect(out.out.join('\n').split('\n').slice(-2)).toEqual(['timezone=Australia/Sydney', 'window_start=21']);
  });
  it('prints the zone an old three-letter timezone stands for, and any other zone in its canonical case', async () => {
    const f = await fixture();
    const zoneLine = async (timezone: string) => {
      const out = f.io();
      const settings = { ...f.settings, get: async (gymId: string) => ({ ...await f.settings.get(gymId), timezone }) };
      expect(await f.command({ settings }).run(['check'], out.io)).toBe(0);
      return out.out.join('\n').split('\n').find((line) => line.startsWith('timezone='));
    };
    expect(await zoneLine('PST')).toBe('timezone=America/Los_Angeles');
    expect(await zoneLine('Europe/Berlin')).toBe('timezone=Europe/Berlin');
    expect(await zoneLine('america/denver')).toBe('timezone=America/Denver');
    expect(await zoneLine('Europe/Kyiv')).toBe('timezone=Europe/Kyiv');
  });
  it('says setup=false, and nothing else, before the setup wizard has created the gym', async () => {
    const f = await fixture(), out = f.io();
    const command = f.command({ hasGym: async () => false, resolveGymId: async () => { throw new Error('Expected exactly one gym in this install'); } });
    expect(await command.run(['check'], out.io)).toBe(0);
    expect(out.out.join('\n').split('\n')).toEqual(['restore=false', 'setup=false']);
    expect(out.err).toEqual([]);
  });
  it('answers only restore=true while a restore holds the install, and records nothing then', async () => {
    const f = await fixture(), out = f.io();
    let read = false;
    const settings = { ...f.settings, get: async (gymId: string) => { read = true; return f.settings.get(gymId); } };
    expect(await f.command({ restoring: async () => true, settings }).run(['check'], out.io)).toBe(0);
    expect(out.out).toEqual(['restore=true']);
    expect(read).toBe(false);
    const record = f.io();
    expect(await f.command({ restoring: async () => true }).run(['record', '--at', '2026-11-03T16:05:00Z', '--result', 'up_to_date', '--from', 'v1.2.3'], record.io)).toBe(1);
    expect(await f.attempts.latest(f.gymId)).toBeNull();
  });
  it('records an attempt for the tile', async () => {
    const f = await fixture(), out = f.io();
    expect(await f.command().run(['record', '--at', '2026-11-03T16:05:00Z', '--result', 'rolled_back', '--reason', 'startup_failed',
      '--from', 'v1.2.3', '--to', 'v1.2.4'], out.io)).toBe(0);
    expect(out.out).toEqual(['Recorded.']);
    expect(await f.attempts.latest(f.gymId)).toEqual({ attemptedAt: '2026-11-03T16:05:00Z', result: 'rolled_back', reason: 'startup_failed',
      fromVersion: 'v1.2.3', toVersion: 'v1.2.4' });
    expect(await f.tile()).toMatchObject({ status: 'warning', details: { result: 'rolled_back' } });
  });
  it('records the failure count and the outage start the host reports', async () => {
    const f = await fixture(), out = f.io();
    expect(await f.command().run(['record', '--at', '2026-11-03T16:05:00Z', '--result', 'rolled_back', '--reason', 'rollback_failed',
      '--from', 'v1.2.3', '--to', 'v1.2.4', '--failures', '1', '--down-at', '2026-11-03T15:02:00Z'], out.io)).toBe(0);
    expect(await f.attempts.latest(f.gymId)).toEqual({ attemptedAt: '2026-11-03T16:05:00Z', result: 'rolled_back', reason: 'rollback_failed',
      fromVersion: 'v1.2.3', toVersion: 'v1.2.4', failures: 1, downAt: '2026-11-03T15:02:00Z' });
    for (const extra of [['--failures', 'two'], ['--failures', '1.5'], ['--failures', '0'], ['--down-at', 'yesterday']]) {
      const refused = f.io();
      expect(await f.command().run(['record', '--at', '2026-11-04T16:05:00Z', '--result', 'rolled_back', '--reason', 'rollback_failed',
        '--from', 'v1.2.3', '--to', 'v1.2.4', ...extra], refused.io), JSON.stringify(extra)).toBe(2);
    }
  });
  it('records a replayed report once while its owner notice is retried', async () => {
    const f = await fixture(), notices: string[] = [];
    const notify = async (_gymId: string, recorded: AutoUpdateAttempt) => {
      notices.push(recorded.attemptedAt);
      if (notices.length === 1) throw new DeliveryError('not_accepted', 'SMTP refused the notice');
    };
    const args = ['record', '--at', '2026-11-03T16:05:00Z', '--result', 'failed', '--reason', 'rollback_failed', '--from', 'v1.2.3', '--to', 'v1.2.4'];
    expect(await f.command({ notify }).run(args, f.io().io)).toBe(3);
    f.clock.advance(3_600_000);
    expect(await f.command({ notify }).run(args, f.io().io)).toBe(0);
    expect(notices).toHaveLength(2);
    const rows = await db.forGym(f.gymId, tx => tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, autoUpdateAttemptAction)));
    expect(rows).toHaveLength(1);
  });
  it('stores later results while a notice waits, and retries the notice without changing the tile', async () => {
    const f = await fixture(), notices: AutoUpdateAttempt[] = [];
    const notify = async (_gymId: string, value: AutoUpdateAttempt) => { notices.push(value); };
    const args = ['--at', '2026-11-03T16:05:00Z', '--result', 'failed', '--reason', 'rollback_failed', '--from', 'v1.2.3', '--to', 'v1.2.4'];
    expect(await f.command({ notify }).run(['record', ...args, '--notice', 'deferred'], f.io().io)).toBe(0);
    expect(notices).toEqual([]);
    // The later report arrives later: rows recorded in the same millisecond have no defined order.
    f.clock.advance(60_000);
    expect(await f.command({ notify }).run(['record', '--at', '2026-11-04T16:05:00Z', '--result', 'up_to_date', '--from', 'v1.2.3'], f.io().io)).toBe(0);
    expect(await f.command({ notify }).run(['notice', ...args], f.io().io)).toBe(0);
    expect(notices.at(-1)).toMatchObject({ result: 'failed' });
    expect(await f.attempts.latest(f.gymId)).toMatchObject({ result: 'up_to_date' });
    const rows = await db.forGym(f.gymId, tx => tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, autoUpdateAttemptAction)));
    expect(rows).toHaveLength(2);
  });
  it('logs unexpected transport errors and uncertain sends without keeping the stored result pending', async () => {
    const f = await fixture();
    for (const error of [new Error('Custom transport is misconfigured'), new DeliveryError('unknown', 'Lost reply')]) {
      const out = f.io();
      expect(await f.command({ notify: async () => { throw error; } }).run(['record', '--at', '2026-11-03T16:05:00Z',
        '--result', 'failed', '--reason', 'rollback_failed', '--from', 'v1.2.3', '--to', 'v1.2.4'], out.io)).toBe(0);
      expect(out.err).toEqual([error.message]);
      expect(out.out).toEqual(['Recorded.']);
    }
    expect(await f.attempts.latest(f.gymId)).toMatchObject({ result: 'failed' });
  });
  it.each(['smtp', 'owners', 'settings'] as const)('keeps a notice after a temporary %s lookup failure and delivers it on retry', async (lookup) => {
    const f = await fixture(), out = f.io(), unavailable = Object.assign(new Error('Database connection temporarily unavailable'), { code: 'CONNECTION_CLOSED' });
    let reads = 0;
    const notify = createAutoUpdateNotices({ env: { APP_ENCRYPTION_KEY: '07'.repeat(32), SMTP_HOST: 'smtp.example.org' },
      clock: f.clock, scope: async (gymId, fn) => {
        // SMTP reads first; the gym settings read follows the owner lookup.
        reads++;
        if (lookup === 'smtp' || lookup === 'settings' && reads === 2) throw unavailable;
        return db.forGym(gymId, fn);
      }, owners: async () => { if (lookup === 'owners') throw unavailable; return []; } });
    const args = ['--at', '2026-11-03T16:05:00Z', '--result', 'failed', '--reason', 'rollback_failed', '--from', 'v1.2.3', '--to', 'v1.2.4'];
    expect(await f.command({ notify }).run(['notice', ...args], out.io)).toBe(3);
    expect(out.err).toEqual([unavailable.message]);
    let sent = false;
    expect(await f.command({ notify: async () => { sent = true; } }).run(['notice', ...args], f.io().io)).toBe(0);
    expect(sent).toBe(true);
    expect(await f.attempts.latest(f.gymId)).toBeNull();
  });
  it('refuses malformed input, an install serving several gyms, and reports failures without a stack', async () => {
    const f = await fixture();
    for (const args of [[], ['check', 'extra'], ['record'], ['record', '--at'], ['record', '--at', '2026-11-03T16:05:00Z', '--result', 'up_to_date', '--from', 'v1.2.3', '--from', 'v1.2.4'],
      ['record', '--at', '2026-11-03T16:05:00Z', '--result', 'updated', '--from', 'v1.2.3'], ['record', '--at', '2026-11-03T16:05:00Z', '--result', 'up_to_date', '--from', 'v1.2.3', '--gym', 'x'],
      ['update']]) {
      const out = f.io();
      expect(await f.command().run(args, out.io), JSON.stringify(args)).toBe(2);
    }
    expect(await f.attempts.latest(f.gymId)).toBeNull();
    const multi = f.io();
    expect(await f.command({ env: { TENANCY: 'multi' } }).run(['check'], multi.io)).toBe(1);
    expect(multi.err).toEqual(['Automatic updates run only on a single-gym install']);
    const broken = f.io();
    expect(await f.command({ resolveGymId: async () => { throw new Error('Expected exactly one gym in this install'); } }).run(['check'], broken.io)).toBe(1);
    expect(broken.err).toEqual(['Expected exactly one gym in this install']);
  });
});
