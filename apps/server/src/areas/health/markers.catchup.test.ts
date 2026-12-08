// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures place audit rows and age a gym's marks by the database's own time, and suspend a gym as an earlier release did.
import { asc, eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The password cleanup is checked against the login's real credential row.
import { auditCatchupMarks, auditEvents, authAccount, gymMarkers, gyms, setGymMarkerLatest, setGymMarkerOnce, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { createGymStatusService } from '../operator/status.js';
import { backendPid, waitForWaiter } from '../privates/fixture.test-helper.js';
import { createStaffInvitationService } from '../staff/profiles.invitations.js';
import { checkSignatureImage } from '../waivers/signature-images.js';
import { gymMarkersCatchup } from './markers.catchup.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2030-01-01T03:47:00Z');
const at = (hour: number) => new Date(Date.UTC(2026, 10, 1, hour));
let gymId: string, otherGym: string;
beforeEach(async () => {
  gymId = uuidv7(); otherGym = uuidv7();
  for (const id of [gymId, otherGym]) await factory('gyms', id);
});

/** An audit row alone, as the earlier release left it. */
const audit = (action: string, targetType: string, targetId: string, occurredAt = at(12), gym = gymId) => database.forGym(gym, tx =>
  tx.insert(auditEvents).values({ gymId: gym, actorKind: 'system', action, targetType, targetId, occurredAt, createdAt: sql`now() - interval '1 hour'` }));
const run = async () => {
  await database.forGym(gymId, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 day'` }));
  await createAuditCatchup({ steps: () => [gymMarkersCatchup], scope: database.forGym }).run(gymId);
};
const markers = (gym = gymId) => database.forGym(gym, tx => tx.select({ key: gymMarkers.key, subjectId: gymMarkers.subjectId, setAt: gymMarkers.setAt })
  .from(gymMarkers).orderBy(asc(gymMarkers.key), asc(gymMarkers.setAt)));

it('refuses a claim of an image an earlier release deleted', async () => {
  const memberId = uuidv7(), imageId = uuidv7(), key = `${gymId}/waivers/${memberId}/signatures/${imageId}.png`;
  const claim = () => database.forGym(gymId, tx => checkSignatureImage(tx, gymId, memberId, key, clock.now()));
  await audit('waiver.signature_image.deleted', 'waiver_signature_image', imageId);
  await audit('waiver.signature_image.deleted', 'waiver_signature_image', uuidv7(), at(12), otherGym);
  await run();
  await expect(claim()).rejects.toMatchObject({ code: 'not_found' });
  expect(await markers()).toEqual([{ key: 'waiver.signature_image.deleted', subjectId: imageId, setAt: at(12) }]);
  expect(await markers(otherGym)).toEqual([]);
});

it('does not run a gym\'s password cleanup again', async () => {
  const { userId } = await factory('staffRoles', gymId, { role: 'coach' });
  await factory('authAccount', gymId, { userId, accountId: userId, password: 'hash-of-a-coach-password' });
  const invitations = createStaffInvitationService({ config: { tenancy: 'single', secret: 's'.repeat(32), production: false, passwordEnabled: true,
    passwordMode: 'auto', smtpConfigured: true }, smtpConfigured: async () => true, mailer: async () => null, database: () => database.system.db });
  await audit('auth.leftover_staff_passwords_checked', 'gym', gymId);
  await run();
  expect(await invitations.removeLeftoverStaffPasswords(gymId, clock)).toBe(0);
  expect(await database.system.db.select({ id: authAccount.id }).from(authAccount).where(eq(authAccount.userId, userId))).toHaveLength(1);
});

it('refuses to resume a suspended gym whose deletion an earlier release started', async () => {
  await database.forSystem(tx => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, gymId)));
  await audit('gym.suspended', 'gym', gymId, at(11));
  await audit('gym.deletion_started', 'gym', gymId);
  // The resume catches the gym up itself.
  await expect(createGymStatusService({ scope: database.forGym, clock })(gymId, 'resume'))
    .rejects.toMatchObject({ code: 'conflict', details: { reason: ['deletion_started'] } });
});

it.each(['gym.suspended', 'gym.deletion_started'] as const)('waits for a transaction that locks the gym and then sets %s, and both commit', async key => {
  // With a mark already there: inserting a first one locks the gym row itself.
  await run();
  await audit(key, 'gym', gymId);
  // A suspend and a deletion's start lock the gym row, then set their marker.
  const locked = Promise.withResolvers<number>(), waiting = Promise.withResolvers<void>();
  const holder = database.forGym(gymId, async tx => {
    await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
    locked.resolve(await backendPid(tx));
    await waiting.promise;
    await setGymMarkerLatest(tx, { gymId, key, subjectId: gymId, at: at(20) });
  });
  const pid = await locked.promise, step = run();
  const settled = Promise.allSettled([holder, step]);
  try { await waitForWaiter(database, pid); } finally { waiting.resolve(); }
  expect(await settled).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
  expect(await markers()).toEqual([{ key, subjectId: gymId, setAt: at(20) }]);
});

it('keeps the first time of a once-only marker and the latest of one that moves, whatever this release wrote or the order read', async () => {
  const deleted = uuidv7(), claimed = uuidv7(), kept = uuidv7(), image = 'waiver_signature_image';
  for (const hour of [14, 13, 15]) {
    await audit('waiver.signature_image.deleted', image, deleted, at(hour));
    await audit('waiver.signature_image.claimed', image, claimed, at(hour));
  }
  // This release's own markers, with older audit rows for the same subjects.
  await database.forGym(gymId, async tx => {
    await setGymMarkerOnce(tx, { gymId, key: 'waiver.signature_image.deleted', subjectId: kept, at: at(20) });
    await setGymMarkerLatest(tx, { gymId, key: 'gym.suspended', subjectId: gymId, at: at(20) });
  });
  await audit('waiver.signature_image.deleted', image, kept, at(10));
  await audit('gym.suspended', 'gym', gymId, at(10));
  // Rows that name something else.
  await audit('gym.deletion_started', 'gym', otherGym);
  await audit('waiver.signature_image.claimed', 'member', uuidv7());
  await run();
  const expected = [
    { key: 'gym.suspended', subjectId: gymId, setAt: at(20) },
    { key: 'waiver.signature_image.claimed', subjectId: claimed, setAt: at(15) },
    { key: 'waiver.signature_image.deleted', subjectId: deleted, setAt: at(13) },
    { key: 'waiver.signature_image.deleted', subjectId: kept, setAt: at(20) },
  ];
  expect(await markers()).toEqual(expected);
  await run();
  expect(await markers()).toEqual(expected);
  expect(await markers(otherGym)).toEqual([]);
});
