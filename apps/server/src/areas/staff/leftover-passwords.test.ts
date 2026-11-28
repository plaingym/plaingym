// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The cleanup tests verify password and session removal in real PostgreSQL.
import { auditEvents, authAccount, authSession, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { TestClock } from '../../core/clock.js';
import type { AuthConfig } from '../../infra/auth/config.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createStaffInvitationService } from './profiles.invitations.js';
import { createLeftoverPasswordJob, jobs } from './profiles.jobs.js';
import { configureStaffProfiles } from './profiles.routes.js';

const db = useTestDatabase(), factory = createFactories(db);
const clock = new TestClock('2030-01-01T03:47:00Z');
const marker = 'auth.leftover_staff_passwords_checked';

/** A gym's invitation service: login-link mode when SMTP is configured, password mode (`auto`) without it. */
function service(smtp: { configured: boolean }, tenancy: 'single' | 'multi' = 'single') {
  const config: AuthConfig = { tenancy, secret: 's'.repeat(32), production: false, passwordEnabled: tenancy === 'single',
    ...(tenancy === 'single' ? { passwordMode: 'auto' as const } : {}), smtpConfigured: smtp.configured };
  return createStaffInvitationService({ config, smtpConfigured: async () => smtp.configured, mailer: async () => null, database: () => db.system.db });
}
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

    // A second run removes nothing, even a password set since, and writes nothing.
    await factory('authAccount', gymId, { userId: admin, accountId: admin, password: 'hash-of-a-new-admin-password' });
    await factory('authSession', gymId, { userId: admin });
    expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
    expect(await credentials(admin)).toHaveLength(1);
    expect(await sessions(gymId, admin)).toHaveLength(1);
    expect(await audits(gymId, 'auth.password_removed')).toHaveLength(2);
    expect(await audits(gymId, marker)).toHaveLength(1);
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
  });
});

describe('staff.leftover_passwords job', () => {
  const context = (gymId: string) => ({ jobId: uuidv7(), gymId, timezone: 'UTC', attempt: 1, clock });
  it('is a daily job that refuses to run without a configured invitation service', async () => {
    const [job] = jobs;
    expect(job).toMatchObject({ id: 'staff.leftover_passwords', cron: '47 3 * * *' });
    await expect(job!.handler({}, context(uuidv7()))).rejects.toThrow('Staff password cleanup is not configured');
    await expect(createLeftoverPasswordJob(() => undefined).handler({}, context(uuidv7()))).rejects.toThrow('Staff password cleanup is not configured');
  });
  it('runs the cleanup for the job\'s gym through the configured service', async () => {
    const gymId = await gym(), coach = await staff(gymId, 'coach');
    configureStaffProfiles({ tenancy: 'single', origin: () => 'https://gym.test', uploadsFor: async id => new FakeUploads(id, clock),
      invitations: service({ configured: true }) });
    await jobs[0]!.handler({}, context(gymId));
    expect(await credentials(coach)).toEqual([]);
    expect(await audits(gymId, marker)).toMatchObject([{ after: { removed: 1 } }]);
  });
});
