// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The cleanup tests verify password and session removal in real PostgreSQL.
import { auditEvents, authAccount, authSession, databaseCode, gymMarkers, staffRoles, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- A test-only system-context pool with room for a lock holder and two runs at once.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { TestClock } from '../../core/clock.js';
import type { AuthConfig } from '../../infra/auth/config.js';
import { createStaffInvitationService, type StaffInvitationOptions } from './profiles.invitations.js';
import { createLeftoverPasswordJob, jobs } from './profiles.jobs.js';

const db = useTestDatabase(), factory = createFactories(db);
const clock = new TestClock('2030-01-01T03:47:00Z');
const marker = 'auth.leftover_staff_passwords_checked';

/**
 * A gym's invitation service: login-link mode when SMTP is configured, password mode (`auto`) without it. `reads` counts
 * the reads of the gym's mode, and `database` replaces the test database's one-connection pool.
 */
function service(smtp: { configured: boolean; reads?: number; read?: () => Promise<void> }, tenancy: 'single' | 'multi' = 'single', database: NonNullable<StaffInvitationOptions['database']> = () => db.system.db) {
  const config: AuthConfig = { tenancy, secret: 's'.repeat(32), production: false, passwordEnabled: tenancy === 'single',
    ...(tenancy === 'single' ? { passwordMode: 'auto' as const } : {}), smtpConfigured: smtp.configured };
  const smtpConfigured = async () => { smtp.reads = (smtp.reads ?? 0) + 1; await smtp.read?.(); return smtp.configured; };
  return createStaffInvitationService({ config, smtpConfigured, mailer: async () => null, database });
}
/** A system-context pool with room for a lock holder beside two runs (the test database's has one connection). */
const roomyPool = () => openConnection(db.appUrl, 4, 'system');
/** Settles with `value` unless `promise` settles first; a run that waits on a lock never does within the limit. */
const within = <T>(promise: Promise<T>, milliseconds: number, value: T) =>
  Promise.race([promise, new Promise<T>(resolve => setTimeout(() => resolve(value), milliseconds))]);
async function gym() {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  return gymId;
}
/** A staff login of the gym with the role, a session there and, unless `password` is false, a password. */
async function staff(gymId: string, role: StaffRole, password = true) {
  const row = await factory('staffRoles', gymId, { role });
  if (password) await factory('authAccount', gymId, { userId: row.userId, accountId: row.userId, password: 'hash-of-a-' + role + '-password' });
  await factory('authSession', gymId, { userId: row.userId });
  return row.userId;
}
const credentials = (userId: string) => db.system.db.select({ id: authAccount.id }).from(authAccount)
  .where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, 'credential')));
const sessions = (gymId: string, userId: string) => db.system.db.select({ id: authSession.id }).from(authSession)
  .where(and(eq(authSession.gymId, gymId), eq(authSession.userId, userId)));
const audits = (gymId: string, action: string) => db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));
/** Every marker row gym `gymId`'s own transaction sees. */
const markers = (gymId: string) => db.forGym(gymId, tx => tx.select({ gymId: gymMarkers.gymId, key: gymMarkers.key,
  subjectId: gymMarkers.subjectId, setAt: gymMarkers.setAt }).from(gymMarkers));
/** PostgreSQL's privilege refusal, whether the query builder wraps the driver's error or not. */
const deniedToApp = (error: unknown) => databaseCode(error) === '42501';
/** Removes the gym's history of the cleanup, as a retention sweep or a lost row could: the app itself never may. */
async function dropAudits(gymId: string) {
  const maintenance = openConnection(db.maintenanceUrl, 1);
  try { await maintenance.sql`delete from audit_events where gym_id = ${gymId} and action = ${marker}`; } finally { await maintenance.close(); }
}

describe('removeLeftoverStaffPasswords', () => {
  it('in login-link mode removes non-owner staff passwords once, ends their gym sessions and records the run', async () => {
    const gymId = await gym(), invitations = service({ configured: true });
    const owner = await staff(gymId, 'owner'), admin = await staff(gymId, 'admin'), coach = await staff(gymId, 'coach');
    const frontDesk = await staff(gymId, 'front_desk', false);
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(2);
    for (const userId of [admin, coach]) {
      expect(await credentials(userId)).toEqual([]);
      expect(await sessions(gymId, userId)).toEqual([]);
    }
    expect(await credentials(owner)).toHaveLength(1);
    expect(await sessions(gymId, owner)).toHaveLength(1);
    expect(await sessions(gymId, frontDesk)).toHaveLength(1);
    const removed = await audits(gymId, 'auth.password_removed');
    expect(removed.map(row => row.targetId).sort()).toEqual([admin, coach].sort());
    expect(removed).toMatchObject([{ actorKind: 'system', actorUserId: null, targetType: 'user', before: null, after: null },
      { actorKind: 'system', actorUserId: null, targetType: 'user', before: null, after: null }]);
    expect(await audits(gymId, marker)).toMatchObject([{ actorKind: 'system', actorUserId: null, targetType: 'gym', targetId: gymId, after: { removed: 2 } }]);
    expect(await markers(gymId)).toEqual([{ gymId, key: marker, subjectId: gymId, setAt: clock.now() }]);

    // A second run removes nothing, even a password set since, and writes nothing.
    await factory('authAccount', gymId, { userId: admin, accountId: admin, password: 'hash-of-a-new-admin-password' });
    await factory('authSession', gymId, { userId: admin });
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    expect(await credentials(admin)).toHaveLength(1);
    expect(await sessions(gymId, admin)).toHaveLength(1);
    expect(await audits(gymId, 'auth.password_removed')).toHaveLength(2);
    expect(await audits(gymId, marker)).toHaveLength(1);
    expect(await markers(gymId)).toHaveLength(1);
  });
  it('never runs a second time once its marker is set, also with the run\'s audit row gone', async () => {
    const gymId = await gym(), smtp = { configured: true, reads: 0 }, invitations = service(smtp);
    const admin = await staff(gymId, 'admin');
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(1);
    await dropAudits(gymId);
    expect(await audits(gymId, marker)).toEqual([]);
    // A password and a session set since the run are kept, by the unlocked check and by the one under the lock.
    await factory('authAccount', gymId, { userId: admin, accountId: admin, password: 'hash-of-a-new-admin-password' });
    await factory('authSession', gymId, { userId: admin });
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    expect(smtp.reads).toBe(1);
    expect(await credentials(admin)).toHaveLength(1);
    expect(await sessions(gymId, admin)).toHaveLength(1);
    expect(await audits(gymId, 'auth.password_removed')).toHaveLength(1);
    expect(await audits(gymId, marker)).toEqual([]);
    expect(await markers(gymId)).toHaveLength(1);
  });
  it('removes nothing in a gym whose marker came without any audit row, as the upgrade backfills it', async () => {
    const gymId = await gym(), smtp = { configured: true, reads: 0 }, invitations = service(smtp);
    const admin = await staff(gymId, 'admin');
    await factory('gymMarkers', gymId, { key: marker, subjectId: gymId, setAt: new Date('2029-06-01T00:00:00Z') });
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    expect(smtp.reads).toBe(0);
    expect(await credentials(admin)).toHaveLength(1);
    expect(await sessions(gymId, admin)).toHaveLength(1);
    expect(await audits(gymId, marker)).toEqual([]);
    expect(await markers(gymId)).toEqual([{ gymId, key: marker, subjectId: gymId, setAt: new Date('2029-06-01T00:00:00Z') }]);
  });
  it('keeps its marker: the app can neither delete it nor move it to another key or subject', async () => {
    const gymId = await gym();
    expect(await service({ configured: true }).removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    await expect(db.forGym(gymId, tx => tx.delete(gymMarkers))).rejects.toSatisfy(deniedToApp);
    await expect(db.forGym(gymId, tx => tx.update(gymMarkers).set({ subjectId: uuidv7() }))).rejects.toSatisfy(deniedToApp);
    await expect(db.forGym(gymId, tx => tx.update(gymMarkers).set({ key: 'gym.deletion_started' }))).rejects.toSatisfy(deniedToApp);
    expect(await markers(gymId)).toEqual([{ gymId, key: marker, subjectId: gymId, setAt: clock.now() }]);
  });
  it('in password mode removes nothing and records the run, so a later run in login-link mode removes nothing', async () => {
    const gymId = await gym(), smtp = { configured: false }, invitations = service(smtp);
    const admin = await staff(gymId, 'admin'), coach = await staff(gymId, 'coach');
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    expect(await audits(gymId, marker)).toMatchObject([{ actorKind: 'system', targetType: 'gym', targetId: gymId, after: { removed: 0 } }]);
    smtp.configured = true;
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    for (const userId of [admin, coach]) {
      expect(await credentials(userId)).toHaveLength(1);
      expect(await sessions(gymId, userId)).toHaveLength(1);
    }
    expect(await audits(gymId, 'auth.password_removed')).toEqual([]);
    expect(await audits(gymId, marker)).toHaveLength(1);
  });
  it('in multi mode removes nothing and records the run', async () => {
    const gymId = await gym(), admin = await staff(gymId, 'admin');
    expect(await service({ configured: true }, 'multi').removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    expect(await credentials(admin)).toHaveLength(1);
    expect(await audits(gymId, marker)).toMatchObject([{ after: { removed: 0 } }]);
  });
  it('leaves another gym\'s roles, passwords and sessions alone', async () => {
    const gymA = await gym(), gymB = await gym(), invitations = service({ configured: true });
    const adminA = await staff(gymA, 'admin'), adminB = await staff(gymB, 'admin');
    // Gym A's admin also has a session in gym B: only gym A's session ends.
    await factory('authSession', gymB, { userId: adminA });
    expect(await invitations.removeLeftoverStaffPasswords(gymA, clock)).toBe(1);
    expect(await credentials(adminA)).toEqual([]);
    expect(await sessions(gymA, adminA)).toEqual([]);
    expect(await sessions(gymB, adminA)).toHaveLength(1);
    expect(await credentials(adminB)).toHaveLength(1);
    expect(await sessions(gymB, adminB)).toHaveLength(1);
    expect(await audits(gymB, 'auth.password_removed')).toEqual([]);
    expect(await audits(gymB, marker)).toEqual([]);
    expect(await markers(gymB)).toEqual([]);
    expect(await markers(gymA)).toEqual([{ gymId: gymA, key: marker, subjectId: gymA, setAt: clock.now() }]);
    // Gym A's marker doesn't stop gym B's own first run.
    expect(await invitations.removeLeftoverStaffPasswords(gymB, clock)).toBe(1);
    expect(await credentials(adminB)).toEqual([]);
  });
  it('never lets one gym write or read another gym\'s marker', async () => {
    const gymA = await gym(), gymB = await gym();
    await factory('gymMarkers', gymB, { key: marker, subjectId: gymB });
    // Gym A's transaction can't add a marker naming gym B, nor one for gym B's subject with gym A's ID.
    await expect(db.forGym(gymA, tx => tx.insert(gymMarkers).values({ gymId: gymB, key: marker, subjectId: gymB, setAt: clock.now() })))
      .rejects.toThrow();
    await expect(db.forGym(gymA, tx => tx.insert(gymMarkers).values({ gymId: gymA, key: marker, subjectId: gymB, setAt: clock.now() })))
      .rejects.toThrow();
    expect(await markers(gymA)).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.update(gymMarkers).set({ setAt: clock.now() }).returning({ id: gymMarkers.id }))).toEqual([]);
    expect(await markers(gymB)).toMatchObject([{ gymId: gymB, subjectId: gymB }]);
  });
  it('after its first run locks no role row and reads no mode, so a role update in progress never makes it wait', async () => {
    const gymId = await gym(), smtp = { configured: true, reads: 0 }, pool = roomyPool();
    try {
      const invitations = service(smtp, 'single', () => pool.db);
      const admin = await staff(gymId, 'admin');
      expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(1);
      expect(smtp.reads).toBe(1);
      // A role edit holds the admin's role row until it ends.
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const holding = new Promise<void>(resolve => { locked = resolve; });
      const edit = scopedDatabase(pool.db).forGym(gymId, async tx => {
        expect(await tx.select({ id: staffRoles.id }).from(staffRoles).where(eq(staffRoles.userId, admin)).for('update')).toHaveLength(1);
        locked();
        await released;
      });
      await holding;
      try {
        expect(await within(invitations.removeLeftoverStaffPasswords(gymId, clock), 5000, -1)).toBe(0);
      } finally { release(); await edit; }
      expect(smtp.reads).toBe(1);
      expect(await audits(gymId, marker)).toHaveLength(1);
    } finally { await pool.close(); }
  });
  it('writes one marker when two first runs overlap in a gym with no staff role to lock', async () => {
    const pool = roomyPool();
    try {
      for (let round = 0; round < 5; round++) {
        const gymId = await gym();
        // Both runs pass the unlocked check and read the mode before either goes on, so both reach the gym's lock.
        let arrived = 0, open!: () => void;
        const together = new Promise<void>(resolve => { open = resolve; });
        const smtp = { configured: true, read: async () => { if (++arrived === 2) open(); await together; } };
        const invitations = service(smtp, 'single', () => pool.db);
        expect(await Promise.all([invitations.removeLeftoverStaffPasswords(gymId, clock), invitations.removeLeftoverStaffPasswords(gymId, clock)])).toEqual([0, 0]);
        expect(await audits(gymId, marker)).toHaveLength(1);
        expect(await markers(gymId)).toHaveLength(1);
      }
    } finally { await pool.close(); }
  });
  it('removes each password once when two first runs overlap with staff to clean up', async () => {
    const pool = roomyPool();
    try {
      for (let round = 0; round < 3; round++) {
        const gymId = await gym(), admin = await staff(gymId, 'admin'), coach = await staff(gymId, 'coach');
        let arrived = 0, open!: () => void;
        const together = new Promise<void>(resolve => { open = resolve; });
        const smtp = { configured: true, read: async () => { if (++arrived === 2) open(); await together; } };
        const invitations = service(smtp, 'single', () => pool.db);
        const removed = await Promise.all([invitations.removeLeftoverStaffPasswords(gymId, clock), invitations.removeLeftoverStaffPasswords(gymId, clock)]);
        expect(removed.sort()).toEqual([0, 2]);
        expect(await audits(gymId, 'auth.password_removed')).toHaveLength(2);
        for (const userId of [admin, coach]) expect(await credentials(userId)).toEqual([]);
        expect(await markers(gymId)).toHaveLength(1);
      }
    } finally { await pool.close(); }
  });
});

describe('staff.leftover_passwords job', () => {
  const context = (gymId: string) => ({ jobId: uuidv7(), gymId, timezone: 'UTC', attempt: 1, clock });
  it('is a daily job that refuses to run without a configured invitation service', async () => {
    expect(jobs).toMatchObject([{ id: 'staff.leftover_passwords', cron: '47 3 * * *' }]);
    await expect(createLeftoverPasswordJob(() => undefined).handler({}, context(uuidv7()))).rejects.toThrow('Staff password cleanup is not configured');
  });
  it('runs the cleanup for the job\'s gym through the configured service', async () => {
    const gymId = await gym(), coach = await staff(gymId, 'coach'), invitations = service({ configured: true });
    await createLeftoverPasswordJob(() => invitations).handler({}, context(gymId));
    expect(await credentials(coach)).toEqual([]);
    expect(await audits(gymId, marker)).toMatchObject([{ after: { removed: 1 } }]);
  });
});
