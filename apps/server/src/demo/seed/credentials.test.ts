// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from 'vitest';
import { eq, isNotNull } from 'drizzle-orm';
import { credentialRecords, credentialSettings, credentialTypeClassTags, credentialTypes, members, staffProfiles } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { addDays, localDate } from '@plaingym/shared/time';
import { configureCredentialProofs } from '../../areas/credentials/proofs.js';
import { TestClock } from '../../core/clock.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { credentialsSeed, demoCredentialTypes, demoMembershipExpiry, demoStaffExpiry } from './credentials.js';
import { expectDemoCredentials } from './credentials.test-helper.js';
import { flavour as bjj } from './flavours/bjj.js';
import { memberKey } from './members.js';
import { portalFixture } from './portal.fixture.test-helper.js';

const db = useTestDatabase();
const clock = new TestClock('2026-10-26T12:00:00Z');
afterEach(() => configureCredentialProofs({ uploadsFor: async () => { throw new Error('unused'); }, retention: 'keep' }));

async function sandbox() {
  const uploads = new Map<string, FakeUploads>(), f = portalFixture(db, false, clock, uploads);
  const { gymId } = await f.service.create();
  const uploadsFor = async (id: string) => {
    if (!uploads.has(id)) uploads.set(id, new FakeUploads(id, clock));
    return uploads.get(id)!;
  };
  return { gymId, uploads, uploadsFor };
}
const read = (gymId: string) => db.forGym(gymId, async tx => ({
  types: await tx.select().from(credentialTypes), records: await tx.select().from(credentialRecords),
  members: await tx.select().from(members), profiles: await tx.select().from(staffProfiles),
}));

describe('the demo credentials seed', { timeout: 180_000 }, () => {
  it('gives the default academy its credentials, as each login reads them, and a rerun changes nothing', async () => {
    const { gymId, uploads, uploadsFor } = await sandbox();
    await expectDemoCredentials(db, gymId, bjj, clock, uploads);
    const before = await read(gymId), today = localDate(clock.now(), 'UTC');
    const expiry = (name: string, type: string) => {
      const typeId = before.types.find(row => row.name === type)!.id;
      const member = before.members.find(row => memberKey(row) === name), profile = before.profiles.find(row => row.displayName === name);
      return before.records.find(row => row.typeId === typeId && (member ? row.memberId === member.id : row.staffProfileId === profile!.id))!.expiresOn;
    };
    for (const [name, days] of Object.entries(demoMembershipExpiry)) expect(expiry(name, 'National governing body'), name).toBe(addDays(today, days));
    expect(expiry('Sam Okafor', demoCredentialTypes.firstAid)).toBe(addDays(today, demoStaffExpiry['Sam Okafor'].firstAid));
    // Restricted records hold a provider and a reference, never a number or a file.
    const background = before.types.find(row => row.name === demoCredentialTypes.background)!;
    expect(background).toMatchObject({ restricted: true, hasNumber: false, allowsProof: false, reminderDays: [] });
    for (const row of before.records.filter(record => record.typeId === background.id))
      expect(row).toMatchObject({ number: null, proofKey: null, provider: expect.any(String), reference: expect.any(String) });
    // The first governing body needs holding to check in, and the expiring types remind 30 and 7 days ahead.
    expect(before.types.find(row => row.name === 'National governing body')).toMatchObject({ requiredToCheckIn: true, checkInGraceDays: 14,
      reminderDays: [30, 7], allowsSelfSubmission: true });

    const files = async () => (await uploads.get(gymId)!.list(`${gymId}/credentials/`)).map(file => file.key).sort();
    const stored = await files();
    expect(stored).toHaveLength(2);
    await credentialsSeed({ scope: db.forGym, clock, uploadsFor }).run({ gymId, timezone: 'UTC', enabledModules: new Set() });
    const after = await read(gymId);
    expect(after.types).toEqual(before.types);
    expect(after.records).toEqual(before.records);
    expect(await files()).toEqual(stored);
  });

  it.each([
    ['the runtime configured', undefined],
    ['the seed command read from its environment', 'always-delete-on-approval'],
  ] as const)('attaches no file to an approved record where the install deletes files on approval (%s)', async (_, proofRetention) => {
    const { gymId, uploadsFor } = await sandbox();
    await db.forGym(gymId, async tx => {
      await tx.delete(credentialRecords);
      await tx.delete(credentialTypeClassTags);
      await tx.delete(credentialTypes);
      await tx.delete(credentialSettings);
    });
    if (!proofRetention) configureCredentialProofs({ uploadsFor, retention: 'delete-on-approval' });
    await credentialsSeed({ scope: db.forGym, clock, uploadsFor, ...proofRetention ? { proofRetention } : {} })
      .run({ gymId, timezone: 'UTC', enabledModules: new Set() });
    const { types } = await read(gymId);
    expect(types.find(row => row.name === demoCredentialTypes.firstAid)).toMatchObject({ allowsProof: true, proofRetention: 'delete_on_approval' });
    const files = await db.forGym(gymId, tx => tx.select().from(credentialRecords).where(isNotNull(credentialRecords.proofKey)));
    expect(files.map(row => row.status)).toEqual(['pending']);
    const [settings] = await db.forGym(gymId, tx => tx.select().from(credentialSettings).where(eq(credentialSettings.gymId, gymId)));
    expect(settings).toMatchObject({ dashboardTile: true, staffDigest: true });
  });
});
