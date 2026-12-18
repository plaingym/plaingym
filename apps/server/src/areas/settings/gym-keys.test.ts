// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, gyms, households, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { encryptSecret, parseEncryptionKey } from '../../core/secrets.js';
import { createCheckinCodeService, deriveCheckinCode, hashCheckinCode } from '../members/checkin-code.js';
import { measureReportStatements } from '../reports/statements.test-helper.js';
import { createGymKeyReplacer, createGymKeyResolver } from './gym-keys.js';

const database = useTestDatabase(), factory = createFactories(database);
const key = parseEncryptionKey('cd'.repeat(32));

it('returns each gym\'s own random key and fails closed without one', async () => {
  const gymA = uuidv7(), gymB = uuidv7(), gymC = uuidv7(), secretA = randomBytes(32), secretB = randomBytes(32);
  await factory('gyms', gymA, { qrKey: encryptSecret(key, { secretClass: 'qr_key', owner: gymA }, secretA.toString('base64url')) });
  await factory('gyms', gymB, { qrKey: encryptSecret(key, { secretClass: 'qr_key', owner: gymB }, secretB.toString('base64url')) });
  await factory('gyms', gymC);
  const resolve = createGymKeyResolver({ key, scope: database.forGym });
  expect(Buffer.from(await resolve(gymA))).toEqual(secretA);
  expect(Buffer.from(await resolve(gymB))).toEqual(secretB);
  await expect(resolve(gymC)).rejects.toMatchObject({ code: 'unavailable' });
  await expect(resolve(uuidv7())).rejects.toMatchObject({ code: 'unavailable' });
  // A different install key cannot decrypt it, and a short key is never accepted.
  await expect(createGymKeyResolver({ key: parseEncryptionKey('ef'.repeat(32)), scope: database.forGym })(gymA)).rejects.toThrow();
  const gymD = uuidv7();
  await factory('gyms', gymD, { qrKey: encryptSecret(key, { secretClass: 'qr_key', owner: gymD }, randomBytes(16).toString('base64url')) });
  await expect(resolve(gymD)).rejects.toMatchObject({ code: 'unavailable' });
  // Gym A's stored key copied into another gym's row doesn't open there: the envelope is bound to gym A.
  const gymE = uuidv7();
  const [stored] = await database.forGym(gymA, (tx) => tx.select({ qrKey: gyms.qrKey }).from(gyms).where(eq(gyms.id, gymA)));
  await factory('gyms', gymE, { qrKey: stored!.qrKey });
  await expect(resolve(gymE)).rejects.toThrow('Unable to decrypt secret');
  expect(Buffer.from(await resolve(gymA))).toEqual(secretA);
});

describe('replacing the key of a gym with more coded members than one statement writes', () => {
  const clock = new TestClock('2026-12-18T12:00:00Z'), resolve = createGymKeyResolver({ key, scope: database.forGym });
  const codes = createCheckinCodeService({ scope: database.forGym, clock, gymKey: resolve });
  /** A gym whose members hold codes at versions 1 to 3, in a household with a PIN. */
  async function codedGym(size: number) {
    const gymId = uuidv7(), secret = randomBytes(32);
    await factory('gyms', gymId, { qrKey: encryptSecret(key, { secretClass: 'qr_key', owner: gymId }, secret.toString('base64url')) });
    const household = await factory('households', gymId, { pinHash: 'ab'.repeat(32) });
    const people = Array.from({ length: size }, (_, i) => ({ id: uuidv7(), version: i % 3 + 1 }));
    await database.forGym(gymId, tx => tx.insert(members).values(people.map(({ id, version }, i) => ({ id, gymId, householdId: household.id,
      firstName: 'Test', lastName: `Member ${i}`, status: 'active', checkinCodeVersion: version,
      checkinCodeHash: hashCheckinCode(deriveCheckinCode(secret, gymId, id, version)) }))));
    return { gymId, secret, people, household };
  }
  const stored = (gymId: string) => database.forGym(gymId, async tx => ({
    gym: await tx.select({ qrKey: gyms.qrKey }).from(gyms).where(eq(gyms.id, gymId)),
    members: await tx.select({ id: members.id, version: members.checkinCodeVersion, hash: members.checkinCodeHash, revision: members.revision })
      .from(members).orderBy(asc(members.id)),
    households: await tx.select({ pinHash: households.pinHash, revision: households.revision }).from(households),
    audits: await tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, 'gym.qr_key.replaced')),
  }));
  const hashes = (gymId: string, secret: Uint8Array, people: readonly { id: string; version: number }[]) =>
    new Map(people.map(({ id, version }) => [id, hashCheckinCode(deriveCheckinCode(secret, gymId, id, version))]));
  const hashesOf = async (gymId: string) => new Map((await stored(gymId)).members.map(({ id, hash }) => [id, hash]));

  it('gives every member a code of the new key in a few statements, and leaves another gym and revoked codes alone', async () => {
    const gym = await codedGym(620), other = await codedGym(3), otherBefore = await stored(other.gymId);
    const revoked = await factory('members', gym.gymId, { householdId: gym.household.id, status: 'active', checkinCodeHash: null });
    const { result, reportStatements } = await measureReportStatements(database.appUrl,
      scope => createGymKeyReplacer({ key, scope, clock })(gym.gymId));
    expect(result).toEqual({ gymId: gym.gymId, checkinCodes: 620, pinsCleared: 1 });
    expect(reportStatements.filter(query => query.includes('fresh(id, hash)'))).toHaveLength(2);
    expect(reportStatements.length).toBeLessThanOrEqual(12);

    const fresh = await resolve(gym.gymId);
    expect(Buffer.from(fresh)).not.toEqual(gym.secret);
    expect(await hashesOf(gym.gymId)).toEqual(new Map<string, string | null>([...hashes(gym.gymId, fresh, gym.people), [revoked.id, null]]));
    // The edges of both statements' rows, through the check-in lookup itself.
    for (const at of [0, 499, 500, 619]) {
      const { id, version } = gym.people[at]!;
      expect(await codes.resolve(gym.gymId, deriveCheckinCode(fresh, gym.gymId, id, version))).toBe(id);
      expect(await codes.resolve(gym.gymId, deriveCheckinCode(gym.secret, gym.gymId, id, version))).toBeNull();
    }
    expect(await stored(other.gymId)).toEqual(otherBefore);
  });

  it('keeps the old key, codes and PINs when a later statement fails', async () => {
    const gym = await codedGym(501), before = await stored(gym.gymId);
    let writes = 0;
    const scope: typeof database.forGym = (gymId, fn) => database.forGym(gymId, (tx) => {
      const update = tx.update.bind(tx);
      vi.spyOn(tx, 'update').mockImplementation(((table: typeof members) => {
        if (table === members && ++writes === 2) throw new Error('connection lost');
        return update(table);
      }) as typeof tx.update);
      return fn(tx);
    });
    await expect(createGymKeyReplacer({ key, scope, clock })(gym.gymId)).rejects.toThrow('connection lost');
    expect(writes).toBe(2);
    expect(await stored(gym.gymId)).toEqual(before);
    const { id, version } = gym.people[0]!;
    expect(await codes.resolve(gym.gymId, deriveCheckinCode(gym.secret, gym.gymId, id, version))).toBe(id);
  });
});
