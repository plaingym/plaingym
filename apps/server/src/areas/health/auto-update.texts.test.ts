// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import type { UpdateChannel, Updater } from '@plaingym/shared/contracts';
import messages from '../../../../../locales/en/health/auto-update.json' with { type: 'json' };
import portugueseMessages from '../../../../../locales/pt-BR/health/auto-update.json' with { type: 'json' };
import { withLocale } from '../../core/language.js';
import { TestClock } from '../../core/clock.js';
import { createAutoUpdateHealthProvider, describeAttempt, patchHoldReason, type AutoUpdateAttempt, type AutoUpdateState } from './auto-update.js';
import { createUpdateAvailableProvider } from './updates.js';

// The wording of the update texts for each channel and updater, with no database: the tile and the banner's hold reason
// read the same attempts the database-backed tests record.
const at = (iso: string) => new Date(iso).toISOString();
const now = new Date('2026-11-03T17:00:00Z');
const attempt = (fields: Partial<AutoUpdateAttempt>): AutoUpdateAttempt =>
  ({ attemptedAt: at('2026-11-03T16:05:00Z'), result: 'up_to_date', reason: null, fromVersion: 'v1.2.3', toVersion: null, ...fields });
const skipped = (reason: AutoUpdateAttempt['reason'], more: Partial<AutoUpdateAttempt> = {}) => attempt({ result: 'skipped', reason, toVersion: 'v1.2.4', ...more });
const rolledBack = (failures: number) => attempt({ result: 'rolled_back', reason: 'health_check_failed', toVersion: 'v1.2.4', failures });
const updaters: Updater[] = ['host', 'sidecar'], channels: UpdateChannel[] = ['stable', 'nightly'];
const tile = (recorded: AutoUpdateAttempt | null, updater: Updater, channel: UpdateChannel, state: Partial<AutoUpdateState> = {}) =>
  describeAttempt(true, recorded, now, state, updater, channel).message;
const hostCommand = 'sudo ./update.sh --patch --now', sidecarCommand = 'docker compose exec updater plaingym-updater patch --now';

describe('update texts for each channel and updater', () => {
  describe.each(updaters)('with the %s updater', (updater) => {
    const command = updater === 'sidecar' ? sidecarCommand : hostCommand;
    it.each([[rolledBack(2), 'failed twice'], [rolledBack(3), 'has failed 3 times'], [skipped('repeated_failure', { failures: 2 }), 'It failed each of the 2 times']])(
      'says a held release waits for a newer patch on the stable channel and for a newer release on the nightly one (%#)', (recorded, held) => {
        const stable = tile(recorded, updater, 'stable'), nightly = tile(recorded, updater, 'nightly');
        expect(stable).toContain(held);
        expect(stable).toContain('wait for a newer patch release');
        expect(stable).toContain(command);
        expect(nightly).toContain(held);
        expect(nightly).toContain('wait for a newer release on the nightly channel');
        expect(nightly).not.toContain('patch release');
        expect(nightly).toContain(command);
      });
    it('promises a retry of a first failure with the channel\'s words', () => {
      expect(tile(rolledBack(1), updater, 'stable')).toContain('unless a newer patch release is out by then');
      const nightly = tile(rolledBack(1), updater, 'nightly');
      expect(nightly).toContain('unless a newer release is out by then');
      expect(nightly).not.toContain('patch release');
    });
    it('words the never-run tile for the channel', () => {
      const stable = tile(null, updater, 'stable'), nightly = tile(null, updater, 'nightly');
      if (updater === 'host') {
        expect(stable).toContain('check for patch releases each night');
        expect(nightly).toContain('check for new releases on the nightly channel each night');
      } else expect(nightly).toBe(stable);
      expect(nightly).not.toContain('patch release');
    });
    it('names the held release\'s failure in the banner\'s hold reason with the channel\'s words', () => {
      const state: AutoUpdateState = { enabled: true, attempt: rolledBack(2) };
      expect(patchHoldReason(state, now, () => false, updater, undefined, false, 'stable')).toContain('wait for a newer patch release');
      const nightly = patchHoldReason(state, now, () => false, updater, undefined, false, 'nightly')!;
      expect(nightly).toContain('wait for a newer release on the nightly channel');
      expect(nightly).not.toContain('patch release');
    });
  });

  it.each(channels)('names the newest release of the %s channel when up to date', (channel) => {
    const text = tile(attempt({}), 'host', channel);
    expect(text).toBe(channel === 'nightly' ? 'Version v1.2.3 is the newest release of its major version on the nightly channel.' : 'Version v1.2.3 is the newest patch release.');
  });

  describe('for the updater container', () => {
    const failedRollback = attempt({ result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4', failures: 1 });
    it('words a failed rollback without the host\'s command', () => {
      expect(tile(failedRollback, 'host', 'stable')).toContain('sudo docker compose ps');
      const sidecar = tile(failedRollback, 'sidecar', 'stable');
      expect(sidecar).toContain('read the updater container\'s log');
      expect(sidecar).not.toContain('docker compose ps');
      // After an update that changed the database nothing starts the previous version again, so no text promises it.
      expect(sidecar).not.toMatch(/each hour|again each/);
    });
    it('words a release key that could not be kept for the project folder', () => {
      const recorded = skipped('release_key_copy_failed');
      expect(tile(recorded, 'host', 'stable')).toContain('install directory');
      const sidecar = tile(recorded, 'sidecar', 'stable');
      expect(sidecar).toContain('project folder');
      expect(sidecar).not.toContain('install directory');
      expect(sidecar).toContain('the next nightly check tries again');
    });
    it('words Update now\'s refusal of a release key copy for the project folder', () => {
      const state: AutoUpdateState = { enabled: true, attempt: skipped('release_key_copy_failed'),
        lastRequest: { version: '1.2.4', requestedBy: uuidv7(), requestedByName: 'Sam', requestedAt: at('2026-11-03T15:00:00Z'), attemptedAt: at('2026-11-03T16:05:00Z'), result: 'failed' } };
      const sidecar = tile(state.attempt, 'sidecar', 'stable', state);
      expect(sidecar).toContain('project folder');
      expect(sidecar).toContain('then ask again from Settings → Updates');
      expect(tile(state.attempt, 'host', 'stable', state)).toContain('install directory');
    });
    it('falls back to the NAS guide\'s step when Update now offers nothing', () => {
      const sidecar = tile(skipped('migrations_changed'), 'sidecar', 'stable');
      expect(sidecar).toContain('Update now in Settings → Updates installs it, or the newer version offered there.');
      expect(sidecar).toContain('When it offers nothing, install it by hand, as the NAS guide\'s Updates section describes.');
      expect(tile(skipped('migrations_changed'), 'host', 'stable')).toContain('Install it by hand with update.sh');
    });
  });

  describe('while an Update now request is pending', () => {
    const request = { version: '1.3.0', requestedBy: uuidv7(), requestedByName: 'Sam', requestedAt: at('2026-11-03T16:30:00Z') };
    it.each([['pull_failed', 'The new version\'s image couldn\'t be downloaded.'], ['release_key_copy_failed', 'free space and permissions'],
      ['snapshot_failed', 'The backup before the update failed.'], ['manifest_unavailable', 'The release manifest couldn\'t be downloaded.']])(
      'promises no nightly retry after a %s refusal', (reason, text) => {
        const recorded = skipped(reason as AutoUpdateAttempt['reason']);
        for (const updater of updaters) {
          const waiting = tile(recorded, updater, 'stable'), pending = tile(recorded, updater, 'stable', { request });
          expect(waiting).toMatch(/next nightly check tries again/i);
          expect(pending, `${updater} ${reason}`).toContain(text);
          expect(pending, `${updater} ${reason}`).not.toMatch(/tries again/i);
        }
      });
    it('leaves the other refusals alone', () => {
      const recorded = skipped('image_check_failed');
      expect(tile(recorded, 'sidecar', 'stable', { request })).toBe(tile(recorded, 'sidecar', 'stable'));
    });
    it('keeps the retry for the banner of a version nothing is waiting on', () => {
      const state: AutoUpdateState = { enabled: true, attempt: skipped('release_key_copy_failed'), previousAttempt: skipped('release_key_copy_failed', { attemptedAt: at('2026-11-02T16:05:00Z') }) };
      expect(patchHoldReason(state, now, () => false, 'sidecar')).toContain('the next nightly check tries again');
      expect(patchHoldReason({ ...state, request }, now, () => false, 'sidecar')).not.toMatch(/tries again/i);
    });
  });

  it.each([['snapshot_failed', 'The backup before the update failed, so nothing was installed.'], ['manifest_unavailable', 'The release manifest couldn\'t be downloaded.']])(
    'says to ask again after Update now\'s own %s, and keeps the retry for the nightly run\'s', (reason, text) => {
      const recorded = skipped(reason as AutoUpdateAttempt['reason']);
      const state: Partial<AutoUpdateState> = { lastRequest: { version: '1.2.4', requestedBy: uuidv7(), requestedByName: 'Sam', requestedAt: at('2026-11-03T15:00:00Z'), attemptedAt: recorded.attemptedAt, result: 'failed' } };
      for (const updater of updaters) {
        expect(tile(recorded, updater, 'stable')).toContain('The next nightly check tries again.');
        const refused = tile(recorded, updater, 'stable', state);
        expect(refused).toContain(text);
        expect(refused).toMatch(/[Aa]sk (for it )?again from Settings → Updates\.$/);
        expect(refused).not.toMatch(/nightly check|tries again/);
        const portuguese = withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => tile(recorded, updater, 'stable', state));
        expect(portuguese).toMatch(/[Pp]eça de novo em Configurações → Atualizações\.$/);
      }
    });

  describe('for texts that name patch releases', () => {
    const badRepository = async (updater: Updater, channel: UpdateChannel) => (await createUpdateAvailableProvider({
      env: { APP_VERSION: '1.2.3', RELEASE_REPOSITORY: 'not a repository', UPDATER: updater, UPDATE_CHANNEL: channel },
    }).read({ gymId: uuidv7(), roles: ['owner'], clock: new TestClock(now.toISOString()) })).message;
    it.each(updaters)('words the switch being off and a version rolled back from for the channel (%s)', (updater) => {
      const off = (channel: UpdateChannel) => describeAttempt(false, null, now, {}, updater, channel).message;
      expect(off('stable')).toBe('Automatic patch updates are off. Turn them on in Settings → Updates.');
      expect(off('nightly')).toBe('Automatic updates are off. Turn them on in Settings → Updates.');
      const recorded = skipped('rolled_back_version');
      expect(tile(recorded, updater, 'stable')).toContain('A newer patch release will.');
      expect(tile(recorded, updater, 'nightly')).toContain('A newer release on the nightly channel will, unless it changes the database.');
      expect(tile(recorded, updater, 'nightly')).not.toMatch(/patch/i);
    });
    it.each(updaters)('words an invalid release repository for the channel (%s)', async (updater) => {
      const stable = await badRepository(updater, 'stable'), nightly = await badRepository(updater, 'nightly');
      expect(stable).toContain('Patch releases can\'t install');
      expect(nightly).toContain('New releases can\'t install');
      expect(nightly).not.toMatch(/patch/i);
      for (const text of [stable, nightly]) expect(text.includes('project folder')).toBe(updater === 'sidecar');
    });
  });

  describe('when the updater last checked in', () => {
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
    const minutes = 60_000;
    const read = async (updater: Updater, state: Partial<AutoUpdateState>, uptimeMs = 60 * minutes) => createAutoUpdateHealthProvider({ tenancy: 'single', env: { APP_VERSION: '1.2.3', UPDATER: updater },
      uptimeMs: () => uptimeMs, state: async () => ({ enabled: true, attempt: attempt({}), timezone: 'UTC', ...state }) }).read({ gymId: uuidv7(), roles: ['owner'], clock: new TestClock(now.toISOString()) });
    const warning = 'The updater container hasn\'t checked in since Nov 2, 2026, 4:00 PM. Check that it is running and read its log.';
    it('warns a day after the updater container\'s last check, and not before', async () => {
      expect(await read('sidecar', { lastCheckIn: hoursAgo(25) })).toMatchObject({ status: 'warning', message: 'Version v1.2.3 is the newest patch release. ' + warning });
      for (const hours of [0, 23, 24]) expect(await read('sidecar', { lastCheckIn: hoursAgo(hours) })).toMatchObject({ status: 'healthy', message: 'Version v1.2.3 is the newest patch release.' });
    });
    it('waits until the app has been up ten minutes, since the container may not have found it yet at boot', async () => {
      const healthy = { status: 'healthy', message: 'Version v1.2.3 is the newest patch release.' };
      for (const uptime of [0, 10 * minutes - 1]) expect(await read('sidecar', { lastCheckIn: hoursAgo(25) }, uptime)).toMatchObject(healthy);
      expect(await read('sidecar', { lastCheckIn: hoursAgo(25) }, 10 * minutes)).toMatchObject({ status: 'warning', message: healthy.message + ' ' + warning });
      // Without the option it is this process's own uptime.
      const uptime = vi.spyOn(process, 'uptime');
      const own = () => createAutoUpdateHealthProvider({ tenancy: 'single', env: { APP_VERSION: '1.2.3', UPDATER: 'sidecar' },
        state: async () => ({ enabled: true, attempt: attempt({}), timezone: 'UTC', lastCheckIn: hoursAgo(25) }) }).read({ gymId: uuidv7(), roles: ['owner'], clock: new TestClock(now.toISOString()) });
      try {
        uptime.mockReturnValue(599);
        expect((await own()).status).toBe('healthy');
        uptime.mockReturnValue(600);
        expect((await own()).status).toBe('warning');
      } finally { uptime.mockRestore(); }
    });
    it('never warns on a server whose own timer runs the updater', async () => {
      expect(await read('host', { lastCheckIn: hoursAgo(25) })).toMatchObject({ status: 'healthy', message: 'Version v1.2.3 is the newest patch release.' });
    });
    it('warns with the switch off too, since Update now waits for the same container', async () => {
      expect(await read('sidecar', { enabled: false, lastCheckIn: hoursAgo(25) })).toMatchObject({ status: 'warning',
        message: 'Automatic patch updates are off. Turn them on in Settings → Updates. ' + warning });
    });
    it('keeps an error an error, and a stale check\'s own text', async () => {
      const failed = attempt({ result: 'failed', reason: 'rollback_failed', toVersion: 'v1.2.4' });
      expect(await read('sidecar', { attempt: failed, lastCheckIn: hoursAgo(25) })).toMatchObject({ status: 'error', message: expect.stringContaining(warning) });
      const stale = await read('sidecar', { attempt: attempt({ attemptedAt: hoursAgo(51) }), lastCheckIn: hoursAgo(51) });
      expect(stale).toMatchObject({ status: 'warning', message: expect.stringContaining('No nightly update check since') });
      expect(stale.message).not.toContain('checked in');
    });
    it('reads in Portuguese', async () => {
      expect((await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => read('sidecar', { lastCheckIn: hoursAgo(25) }))).message)
        .toContain('O contêiner de atualização não faz contato desde');
    });
  });

  describe('for infrastructure reasons', () => {
    it.each([['infrastructure_check_failed', 'PostgreSQL, Caddy or tunnel image'], ['infrastructure_failed', 'PostgreSQL, Caddy or the tunnel']])(
      'names the tunnel in %s', (reason, text) => {
        const recorded = reason === 'infrastructure_failed' ? attempt({ result: 'rolled_back', reason, toVersion: 'v1.2.4', failures: 1 }) : skipped(reason as AutoUpdateAttempt['reason']);
        expect(tile(recorded, 'host', 'stable')).toContain(text);
        expect(portugueseMessages[`reason.${reason}` as keyof typeof portugueseMessages]).toContain('túnel');
      });
  });

  describe('in the banner\'s hold reason', () => {
    const quiet: AutoUpdateState = { enabled: true, attempt: attempt({ attemptedAt: at('2026-11-01T00:00:00Z') }) };
    it('leaves the timer command to the updating guide on a server with its own timer', () => {
      const host = patchHoldReason(quiet, now, () => false, 'host')!;
      expect(host).toContain('No nightly update check since');
      expect(host).toContain('The updating guide says how to check the timer.');
      expect(host).not.toContain('systemctl');
      expect(tile(quiet.attempt, 'host', 'stable', quiet)).toContain('systemctl status plaingym-update.timer');
      const neverRun = patchHoldReason({ enabled: true, attempt: null, firstSeen: '2026-10-30T00:00:00Z' }, now, () => false, 'host')!;
      expect(neverRun).toContain('The updating guide says how to check the timer.');
      expect(neverRun).not.toContain('systemctl');
    });
    it('keeps the updater container\'s text, which has no command', () => {
      expect(patchHoldReason(quiet, now, () => false, 'sidecar')).toContain('Check that the project\'s updater container is running and read its log.');
    });
  });

  it('has every new text in Portuguese too', () => {
    const variants = Object.keys(messages).filter(key => /\.(nightly|pending)\./.test(key) || /^(hold\.(stale|neverRunStale|sidecar\.badRepository)|reason\.sidecar\.(rollback_failed|release_key_copy_failed))/.test(key));
    expect(variants.length).toBeGreaterThanOrEqual(14);
    for (const key of variants) expect(portugueseMessages, key).toHaveProperty([key]);
  });
  it('reads a variant in Portuguese', () => {
    const text = withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => tile(rolledBack(2), 'sidecar', 'nightly'));
    expect(text).toContain('canal noturno');
    expect(text).toContain(sidecarCommand);
  });
});
