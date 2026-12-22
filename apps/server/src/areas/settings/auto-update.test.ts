// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, gyms, RevisionConflictError, staffRoles, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createStaffDirectory } from '../../infra/auth/staff-directory.js';
import { checkInIntervalMs, createAutoUpdateSettings } from './auto-update.js';

const db = useTestDatabase(), factory = createFactories(db);
const staffNames = (mode: 'single' | 'multi') => createStaffDirectory(() => db.system.db, mode).names;
async function fixture(settings: Record<string, unknown> = {}) {
  const gymId = uuidv7();
  await factory('gyms', gymId, { timezone: 'America/Denver', settings });
  const clock = new TestClock('2026-11-03T12:00:00Z');
  const user = await factory('authUser', gymId);
  const service = createAutoUpdateSettings({ scope: db.forGym, clock, staffNames: staffNames('single') });
  const row = async () => (await db.forGym(gymId, tx => tx.select({ settings: gyms.settings, revision: gyms.revision }).from(gyms).where(eq(gyms.id, gymId))))[0]!;
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  return { gymId, user, service, row, context, clock };
}

describe('automatic update setting', () => {
  it('persists the first observation once across concurrent readers and switch updates without moving revisions', async () => {
    const f = await fixture({ setup: { completed: true } }), revision = (await f.row()).revision;
    const seen = f.clock.now().toISOString();
    expect(await Promise.all([f.service.firstSeen(f.gymId), f.service.firstSeen(f.gymId)])).toEqual([seen, seen]);
    f.clock.advance(86_400_000);
    expect(await createAutoUpdateSettings({ scope: db.forGym, clock: f.clock }).firstSeen(f.gymId)).toBe(seen);
    expect(await f.service.get(f.gymId)).toMatchObject({ revision: 1 });
    await f.service.update(f.context, { enabled: false, revision: 1 });
    expect((await f.row()).settings).toEqual({ setup: { completed: true }, automaticUpdatesFirstSeen: seen, automaticUpdates: { enabled: false, revision: 2, windowStart: 2 } });
    expect((await f.row()).revision).toBe(revision);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.automatic_updates.first_seen')));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorKind: 'system', after: { firstSeen: seen }, occurredAt: new Date(seen) });
    const other = await fixture();
    other.clock.advance(10_000);
    expect(await other.service.firstSeen(other.gymId)).toBe(other.clock.now().toISOString());
    expect(await f.service.firstSeen(f.gymId)).toBe(seen);
    const asOther = ((_gymId: string, fn: Parameters<typeof db.forGym>[1]) => db.forGym(other.gymId, fn)) as typeof db.forGym;
    await expect(createAutoUpdateSettings({ scope: asOther, clock: f.clock }).firstSeen(f.gymId)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('keeps the updater\'s last check-in, written at most every half hour, with no audit row or revision', async () => {
    const f = await fixture({ setup: { completed: true } }), other = await fixture(), before = await f.row(), first = f.clock.now().toISOString();
    expect(await f.service.lastCheckIn(f.gymId)).toBeNull();
    await Promise.all([f.service.recordCheckIn(f.gymId), f.service.recordCheckIn(f.gymId)]);
    expect((await f.row()).settings).toEqual({ setup: { completed: true }, automaticUpdatesCheckedInAt: first });
    f.clock.advance(checkInIntervalMs - 1);
    await f.service.recordCheckIn(f.gymId);
    expect(await f.service.lastCheckIn(f.gymId)).toBe(first);
    f.clock.advance(1);
    await f.service.recordCheckIn(f.gymId);
    const second = f.clock.now().toISOString();
    expect(await f.service.lastCheckIn(f.gymId)).toBe(second);
    // The server's clock was set back: the time ahead of it is replaced, so a stopped updater can't hide behind it.
    f.clock.advance(-86_400_000);
    await f.service.recordCheckIn(f.gymId);
    expect(await f.service.lastCheckIn(f.gymId)).toBe(f.clock.now().toISOString());
    expect((await f.row()).revision).toBe(before.revision);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents))).toEqual([]);
    expect(await other.service.lastCheckIn(other.gymId)).toBeNull();
    for (const automaticUpdatesCheckedInAt of [null, 5, 'soon']) {
      const odd = await fixture({ automaticUpdatesCheckedInAt });
      expect(await odd.service.lastCheckIn(odd.gymId)).toBeNull();
    }
  });
  it('keeps a change in who can write in the project folder at once, in its own gym, with no audit row', async () => {
    const f = await fixture(), other = await fixture(), first = f.clock.now().toISOString();
    await f.service.recordCheckIn(f.gymId, false);
    expect((await f.row()).settings).toEqual({ automaticUpdatesCheckedInAt: first, automaticUpdatesFolderWritable: false });
    f.clock.advance(60_000);
    await f.service.recordCheckIn(f.gymId, true);
    expect(await f.service.folderWritable(f.gymId)).toBe(true);
    expect(await other.service.folderWritable(other.gymId)).toBe(false);
    // Unchanged or unsaid, nothing is written within the half hour, and what is stored stays after it.
    const kept = (await f.row()).settings;
    f.clock.advance(60_000);
    await f.service.recordCheckIn(f.gymId, true);
    await f.service.recordCheckIn(f.gymId);
    expect((await f.row()).settings).toEqual(kept);
    f.clock.advance(checkInIntervalMs);
    await f.service.recordCheckIn(f.gymId);
    expect(await f.service.folderWritable(f.gymId)).toBe(true);
    await f.service.recordCheckIn(f.gymId, false);
    expect(await f.service.folderWritable(f.gymId)).toBe(false);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents))).toEqual([]);
  });
  it('keeps an updater older than the app with the time it was first seen, in its own gym, with no audit row', async () => {
    const f = await fixture(), other = await fixture(), first = f.clock.now().toISOString();
    expect(await f.service.updaterBehind(f.gymId)).toBeNull();
    await f.service.recordCheckIn(f.gymId, false, 'v1.2.3');
    expect(await f.service.updaterBehind(f.gymId)).toEqual({ version: 'v1.2.3', since: first });
    expect(await other.service.updaterBehind(other.gymId)).toBeNull();
    // Said again, or another old release: the time stays. Unsaid, what is stored stays.
    f.clock.advance(checkInIntervalMs);
    await f.service.recordCheckIn(f.gymId, false, 'v1.2.3');
    await f.service.recordCheckIn(f.gymId, false, 'v1.2.4');
    await f.service.recordCheckIn(f.gymId);
    expect(await f.service.updaterBehind(f.gymId)).toEqual({ version: 'v1.2.4', since: first });
    // Once it caught up, a later one starts a new time.
    await f.service.recordCheckIn(f.gymId, false, null);
    expect(await f.service.updaterBehind(f.gymId)).toBeNull();
    f.clock.advance(60_000);
    await f.service.recordCheckIn(f.gymId, false, 'v1.2.4');
    expect(await f.service.updaterBehind(f.gymId)).toEqual({ version: 'v1.2.4', since: f.clock.now().toISOString() });
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents))).toEqual([]);
    for (const automaticUpdatesUpdaterBehind of [null, 'v1.2.3', { version: 'v1.2.3' }, { version: 5, since: first }, { version: 'v1.2.3', since: 'soon' }]) {
      const odd = await fixture({ automaticUpdatesUpdaterBehind });
      expect(await odd.service.updaterBehind(odd.gymId)).toBeNull();
    }
  });
  it('is on by default and reports the gym timezone the updater uses for its nightly window', async () => {
    const f = await fixture();
    expect(await f.service.get(f.gymId)).toEqual({ enabled: true, revision: 1, windowStart: 2, timezone: 'America/Denver' });
  });
  it('keeps the owner\'s window start hour beside the switch, bumping its revision', async () => {
    const f = await fixture({ setup: { completed: true } });
    expect(await f.service.update(f.context, { enabled: true, windowStart: 21, revision: 1 })).toEqual({ enabled: true, revision: 2, windowStart: 21, timezone: 'America/Denver' });
    // A save that leaves the hour out keeps it.
    expect(await f.service.update(f.context, { enabled: false, revision: 2 })).toMatchObject({ enabled: false, revision: 3, windowStart: 21 });
    expect(await f.service.get(f.gymId)).toMatchObject({ enabled: false, revision: 3, windowStart: 21 });
    expect((await f.row()).settings).toEqual({ setup: { completed: true }, automaticUpdates: { enabled: false, revision: 3, windowStart: 21 } });
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.automatic_updates.updated')));
    expect(audits.map(row => [row.before, row.after])).toEqual(expect.arrayContaining([
      [{ enabled: true, windowStart: 2 }, { enabled: true, windowStart: 21 }], [{ enabled: true, windowStart: 21 }, { enabled: false, windowStart: 21 }]]));
    expect(await f.service.update(f.context, { enabled: false, windowStart: 0, revision: 3 })).toMatchObject({ windowStart: 0, revision: 4 });
    // Past 21 the window would cross midnight: refused, and nothing changes.
    await expect(f.service.update(f.context, { enabled: true, windowStart: 22, revision: 4 })).rejects.toMatchObject({ name: 'ZodError' });
    await expect(f.service.update(f.context, { enabled: true, windowStart: 3, revision: 3 })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await f.service.get(f.gymId)).toMatchObject({ enabled: false, revision: 4, windowStart: 0 });
  });
  it('reads a stored start hour outside 0 to 21 as the default', async () => {
    for (const windowStart of [22, -1, 2.5, '21', null]) {
      const f = await fixture({ automaticUpdates: { enabled: true, revision: 4, windowStart } });
      expect(await f.service.get(f.gymId)).toMatchObject({ revision: 4, windowStart: 2 });
    }
    const late = await fixture({ automaticUpdates: { enabled: true, revision: 4, windowStart: 21 } });
    expect(await late.service.get(late.gymId)).toMatchObject({ windowStart: 21 });
  });
  it('saves a change with its own revision, keeps the other settings and the gym revision, and audits it', async () => {
    const f = await fixture({ setup: { completed: true } });
    const gymRevision = (await f.row()).revision;
    expect(await f.service.update(f.context, { enabled: false, revision: 1 })).toEqual({ enabled: false, revision: 2, windowStart: 2, timezone: 'America/Denver' });
    expect(await f.service.get(f.gymId)).toMatchObject({ enabled: false, revision: 2 });
    const row = await f.row();
    expect(row.settings).toEqual({ setup: { completed: true }, automaticUpdates: { enabled: false, revision: 2, windowStart: 2 } });
    // The other settings sections share the gym revision; this switch doesn't move it.
    expect(row.revision).toBe(gymRevision);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'settings.automatic_updates.updated'), eq(auditEvents.targetId, f.gymId))));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorKind: 'user', actorUserId: f.user.id, before: { enabled: true }, after: { enabled: false } });
    expect(await f.service.update(f.context, { enabled: true, revision: 2 })).toMatchObject({ enabled: true, revision: 3 });
  });
  it('refuses a stale revision and changes nothing', async () => {
    const f = await fixture();
    await f.service.update(f.context, { enabled: false, revision: 1 });
    await expect(f.service.update(f.context, { enabled: true, revision: 1 })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await f.service.get(f.gymId)).toMatchObject({ enabled: false, revision: 2 });
  });
  it('reads anything but an explicit false as on', async () => {
    for (const automaticUpdates of [null, 'off', { enabled: 'no' }, { enabled: 0 }, { revision: -4 }]) {
      const f = await fixture({ automaticUpdates });
      expect(await f.service.get(f.gymId)).toMatchObject({ enabled: true, revision: 1 });
    }
    const off = await fixture({ automaticUpdates: { enabled: false, revision: 7 } });
    expect(await off.service.get(off.gymId)).toMatchObject({ enabled: false, revision: 7 });
  });
  it('stores an owner\'s update request with its own revision, and audits the request and the cancel', async () => {
    const f = await fixture({ setup: { completed: true } }), gymRevision = (await f.row()).revision;
    expect(await f.service.request(f.gymId)).toEqual({ revision: 1, request: null, lastRequest: null });
    const requested = { version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z', requestedBy: f.user.id };
    expect(await f.service.requestUpdate(f.context, { version: '1.3.0', revision: 1 })).toEqual({ revision: 2, request: requested, lastRequest: null });
    // Beside the switch, which keeps its own revision, and the gym's.
    expect((await f.row()).settings).toEqual({ setup: { completed: true }, automaticUpdateRequest: { revision: 2, pending: requested, last: null } });
    expect((await f.row()).revision).toBe(gymRevision);
    expect(await f.service.get(f.gymId)).toMatchObject({ revision: 1 });
    await expect(f.service.requestUpdate(f.context, { version: '1.3.1', revision: 1 })).rejects.toBeInstanceOf(RevisionConflictError);
    await expect(f.service.cancelRequest(f.context, { revision: 1 })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await f.service.request(f.gymId)).toMatchObject({ revision: 2, request: requested });
    expect(await f.service.cancelRequest(f.context, { revision: 2 })).toEqual({ revision: 3, request: null, lastRequest: null });
    // Nothing pending: a cancel changes nothing and writes no audit.
    expect(await f.service.cancelRequest(f.context, { revision: 3 })).toEqual({ revision: 3, request: null, lastRequest: null });
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, f.gymId)));
    expect(audits.filter(row => row.action.startsWith('settings.automatic_updates.update_request')).map(row => [row.action, row.actorUserId, row.before, row.after])).toEqual(expect.arrayContaining([
      ['settings.automatic_updates.update_requested', f.user.id, null, { version: '1.3.0' }],
      ['settings.automatic_updates.update_request_cancelled', f.user.id, { version: '1.3.0' }, null]]));
    expect(audits.filter(row => row.action.startsWith('settings.automatic_updates.update_request'))).toHaveLength(2);
    // Only a person asks for an update; the version is the update check's form.
    await expect(f.service.requestUpdate({ gymId: f.gymId, actor: { kind: 'system' } }, { version: '1.3.0', revision: 3 })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.service.requestUpdate(f.context, { version: 'latest', revision: 3 })).rejects.toMatchObject({ name: 'ZodError' });
    expect(await f.service.request(f.gymId)).toMatchObject({ revision: 3, request: null });
  });
  it('finishes a request when the updater reports an attempt at its version, and keeps how it ended', async () => {
    const f = await fixture();
    await f.service.requestUpdate(f.context, { version: '1.3.0', revision: 1 });
    const report = (fields: { result: string; toVersion: string | null; attemptedAt?: string }) =>
      f.service.finishRequest(f.gymId, { attemptedAt: '2026-11-03T12:30:00Z', ...fields });
    // Another version, a nightly run's skip of it, a skip that names none, a report from before the request: the request stays.
    expect(await report({ result: 'updated', toVersion: 'v1.2.9' })).toBe(false);
    expect(await report({ result: 'skipped', toVersion: 'v1.3.0' })).toBe(false);
    expect(await f.service.finishRequest(f.gymId, { result: 'skipped', toVersion: 'v1.2.9', attemptedAt: '2026-11-03T12:30:00Z' }, { updateNow: true })).toBe(false);
    expect(await f.service.finishRequest(f.gymId, { result: 'skipped', toVersion: null, attemptedAt: '2026-11-03T12:30:00Z' }, { updateNow: true })).toBe(false);
    expect(await report({ result: 'up_to_date', toVersion: null })).toBe(false);
    expect(await f.service.finishRequest(f.gymId, { result: 'skipped', toVersion: 'v1.3.0', attemptedAt: '2026-11-03T11:59:59Z' }, { updateNow: true })).toBe(false);
    expect(await report({ result: 'updated', toVersion: 'v1.3.0', attemptedAt: '2026-11-03T11:59:59Z' })).toBe(false);
    expect(await f.service.request(f.gymId)).toMatchObject({ revision: 2, request: { version: '1.3.0' } });
    expect(await report({ result: 'rolled_back', toVersion: 'v1.3.0' })).toBe(true);
    const last = { version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z', requestedBy: f.user.id, result: 'rolled_back', attemptedAt: '2026-11-03T12:30:00Z' };
    expect(await f.service.request(f.gymId)).toEqual({ revision: 3, request: null, lastRequest: last });
    // A replay finds nothing pending.
    expect(await report({ result: 'rolled_back', toVersion: 'v1.3.0' })).toBe(false);
    expect(await f.service.request(f.gymId)).toMatchObject({ revision: 3 });
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.automatic_updates.update_request_finished')));
    expect(audits.map(row => [row.actorKind, row.after])).toEqual([['system', { version: '1.3.0', result: 'rolled_back' }]]);
    // A new request keeps the last one's result until it finishes too.
    expect(await f.service.requestUpdate(f.context, { version: '1.3.0', revision: 3 })).toMatchObject({ revision: 4, request: { version: '1.3.0' }, lastRequest: last });
  });
  it('ends a request Update now\'s run refused, as failed, so it isn\'t asked for again at every check', async () => {
    const f = await fixture();
    await f.service.requestUpdate(f.context, { version: '1.3.0', revision: 1 });
    expect(await f.service.finishRequest(f.gymId, { result: 'skipped', toVersion: 'v1.3.0', attemptedAt: '2026-11-03T12:05:00Z' }, { updateNow: true })).toBe(true);
    expect(await f.service.request(f.gymId)).toEqual({ revision: 3, request: null,
      lastRequest: { version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z', requestedBy: f.user.id, result: 'failed', attemptedAt: '2026-11-03T12:05:00Z' } });
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.automatic_updates.update_request_finished')));
    expect(audits.map(row => row.after)).toEqual([{ version: '1.3.0', result: 'failed' }]);
  });
  it('ends a request as updated once the server runs its version or a newer one, however it got there', async () => {
    const f = await fixture(), requested = { version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z', requestedBy: f.user.id };
    const finished = async (result: string) =>
      expect(await f.service.request(f.gymId)).toMatchObject({ request: null, lastRequest: { ...requested, result } });
    const ask = async () => f.service.requestUpdate(f.context, { version: '1.3.0', revision: (await f.service.request(f.gymId)).revision });
    // The nightly run installs a newer patch than the one asked for.
    await ask();
    expect(await f.service.finishRequest(f.gymId, { result: 'updated', fromVersion: 'v1.2.9', toVersion: 'v1.3.1', attemptedAt: '2026-11-03T12:30:00Z' })).toBe(true);
    await finished('updated');
    // A nightly check finds the server already there (an owner updated by hand), or a rollback leaves it past the request.
    for (const fields of [{ result: 'up_to_date', fromVersion: 'v1.3.0', toVersion: null }, { result: 'rolled_back', fromVersion: 'v1.3.2', toVersion: 'v1.4.0' }]) {
      await ask();
      // An older report, and one whose running version is below the request, leave it.
      expect(await f.service.finishRequest(f.gymId, { ...fields, attemptedAt: '2026-11-03T11:59:00Z' })).toBe(false);
      expect(await f.service.finishRequest(f.gymId, { ...fields, fromVersion: 'v1.2.9', attemptedAt: '2026-11-03T12:30:00Z' })).toBe(false);
      expect(await f.service.finishRequest(f.gymId, { ...fields, attemptedAt: '2026-11-03T12:30:00Z' })).toBe(true);
      await finished('updated');
    }
    // Update now's own run refuses a version a nightly run already passed: no failure, the request is done.
    await ask();
    expect(await f.service.finishRequest(f.gymId, { result: 'skipped', fromVersion: 'v1.3.1', toVersion: 'v1.3.0', attemptedAt: '2026-11-03T12:30:00Z' },
      { updateNow: true })).toBe(true);
    await finished('updated');
    // A failed attempt says nothing about what runs now, and a development build compares with nothing.
    const { revision } = await ask();
    expect(await f.service.finishRequest(f.gymId, { result: 'failed', fromVersion: 'v1.3.1', toVersion: 'v1.4.0', attemptedAt: '2026-11-03T12:30:00Z' })).toBe(false);
    expect(await f.service.settleRequest(f.gymId, '0.0.0-dev')).toBe(false);
    expect(await f.service.settleRequest(f.gymId, '1.2.9')).toBe(false);
    expect(await f.service.request(f.gymId)).toMatchObject({ revision, request: { version: '1.3.0' } });
    // The app's own version at or past it settles it, at the time it was seen.
    f.clock.advance(60_000);
    expect(await f.service.settleRequest(f.gymId, '1.3.0')).toBe(true);
    expect((await f.service.request(f.gymId)).lastRequest).toEqual({ ...requested, result: 'updated', attemptedAt: f.clock.now().toISOString() });
    expect(await f.service.settleRequest(f.gymId, '1.3.0')).toBe(false);
  });
  it('reads a stored request that doesn\'t parse as none', async () => {
    for (const automaticUpdateRequest of [null, 'x', { revision: 'two', pending: { version: 'v1' } }, { revision: 5, pending: { version: '1.3.0' } }]) {
      const f = await fixture({ automaticUpdateRequest });
      expect(await f.service.request(f.gymId)).toMatchObject({ request: null, lastRequest: null });
    }
    const kept = await fixture({ automaticUpdateRequest: { revision: 5, pending: null, last: null } });
    expect(await kept.service.request(kept.gymId)).toEqual({ revision: 5, request: null, lastRequest: null });
  });
  it('names who asked from this gym\'s staff, as no one once they left it, and never from another gym', async () => {
    const f = await fixture();
    // The setup owner holds a role and no staff profile: named by their sign-in name (one gym per install), else their email.
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'owner' });
    const saved = await f.service.requestUpdate(f.context, { version: '1.3.0', revision: 1 });
    expect(f.user.name).not.toBe('');
    expect((await f.service.namedRequest(f.gymId)).request).toMatchObject({ requestedBy: f.user.id, requestedByName: f.user.name });
    expect((await createAutoUpdateSettings({ scope: db.forGym, clock: f.clock, staffNames: staffNames('multi') }).namedRequest(f.gymId)).request)
      .toMatchObject({ requestedBy: f.user.id, requestedByName: f.user.email });
    // A state the caller holds (the one a change just saved) is named the same way.
    expect((await f.service.name(f.gymId, saved)).request).toMatchObject({ version: '1.3.0', requestedByName: f.user.name });
    await factory('staffProfiles', f.gymId, { userId: f.user.id, displayName: 'Ana Owner' });
    const stored = (await f.row()).settings as { automaticUpdateRequest: { pending: Record<string, unknown> } };
    // Nothing new is stored: the name is read, never kept.
    expect(Object.keys(stored.automaticUpdateRequest.pending).sort()).toEqual(['requestedAt', 'requestedBy', 'version']);
    expect((await f.service.namedRequest(f.gymId)).request).toEqual({ version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z',
      requestedBy: f.user.id, requestedByName: 'Ana Owner' });
    // Off the staff: the profile stays, but without a role here the asking user names no one.
    await db.forGym(f.gymId, tx => tx.delete(staffRoles).where(eq(staffRoles.userId, f.user.id)));
    expect((await f.service.namedRequest(f.gymId)).request).toMatchObject({ requestedBy: f.user.id, requestedByName: null });
    // The same user on another gym's staff, under another name, still names no one here; that gym reads its own name.
    const other = await fixture();
    await factory('staffRoles', other.gymId, { userId: f.user.id, role: 'owner' });
    await factory('staffProfiles', other.gymId, { userId: f.user.id, displayName: 'Other Gym Name' });
    const last = { version: '1.3.0', requestedAt: '2026-11-03T11:00:00.000Z', requestedBy: f.user.id, result: 'updated', attemptedAt: '2026-11-03T11:30:00Z' };
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ settings: { automaticUpdateRequest: { revision: 3, pending: null, last } } }).where(eq(gyms.id, f.gymId)));
    await db.forGym(other.gymId, tx => tx.update(gyms).set({ settings: { automaticUpdateRequest: { revision: 3, pending: null, last } } }).where(eq(gyms.id, other.gymId)));
    expect(await f.service.namedRequest(f.gymId)).toEqual({ revision: 3, request: null, lastRequest: { ...last, requestedByName: null } });
    expect((await other.service.namedRequest(other.gymId)).lastRequest).toMatchObject({ requestedByName: 'Other Gym Name' });
  });
  it('changes only its own gym', async () => {
    const a = await fixture(), b = await fixture();
    await a.service.update(a.context, { enabled: false, revision: 1 });
    expect(await b.service.get(b.gymId)).toMatchObject({ enabled: true, revision: 1 });
    // In gym B's scope gym A's row isn't there: row-level security hides it.
    expect(await db.forGym(b.gymId, tx => tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, a.gymId)))).toEqual([]);
    const asGymB = ((_gymId: string, fn: Parameters<typeof db.forGym>[1]) => db.forGym(b.gymId, fn)) as typeof db.forGym;
    const service = createAutoUpdateSettings({ scope: asGymB });
    await expect(service.update({ gymId: a.gymId, actor: { kind: 'system' } }, { enabled: true, revision: 2 })).rejects.toMatchObject({ code: 'not_found' });
    expect(await a.service.get(a.gymId)).toMatchObject({ enabled: false, revision: 2 });
  });
});
