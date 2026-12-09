// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { auditEvents, gyms, households, RevisionConflictError, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../core/clock.js';
import { decryptSecret, encryptSecret, openSecret } from '../core/secrets.js';
import { createGymKeyReplacer, createGymKeyResolver } from '../areas/settings/gym-keys.js';
import { createCheckinCodeService } from '../areas/members/checkin-code.js';
import { hashHouseholdPin, verifyHouseholdPin } from '../areas/members/pin.js';
import { createQrKeySubcommand } from './gyms-qr-key.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-09T12:00:00Z');
const encryptionKey = randomBytes(32), gymA = uuidv7(), gymB = uuidv7(), gymC = uuidv7(), gymD = uuidv7();
const gymKey = createGymKeyResolver({ key: encryptionKey, scope: db.forGym });
const codes = createCheckinCodeService({ scope: db.forGym, clock, gymKey });
const replace = createGymKeyReplacer({ key: encryptionKey, scope: db.forGym, clock });
const sealedKey = async (gymId: string) => (await db.forGym(gymId, (tx) => tx.select({ qrKey: gyms.qrKey }).from(gyms).where(eq(gyms.id, gymId))))[0]!.qrKey;
const pinHash = async (gymId: string, id: string) => (await db.forGym(gymId, (tx) => tx.select({ pinHash: households.pinHash }).from(households)
  .where(eq(households.id, id))))[0]!.pinHash;
const io = () => ({ stdout: vi.fn<(message: string) => void>(), stderr: vi.fn<(message: string) => void>() });
const command = (mode: 'multi' | 'single' = 'multi') => createQrKeySubcommand({ mode, replace });

beforeAll(async () => {
  for (const gym of [gymA, gymB, gymC, gymD]) await factory('gyms', gym, { qrKey: encryptSecret(encryptionKey, { secretClass: 'qr_key', owner: gym }, randomBytes(32).toString('base64url')) });
});
/** A member with an issued check-in code, in a household with PIN 2468. */
async function person(gymId: string) {
  const household = await factory('households', gymId), secret = await gymKey(gymId);
  await db.forGym(gymId, (tx) => tx.update(households).set({ pinHash: hashHouseholdPin(secret, gymId, household.id, '2468') })
    .where(eq(households.id, household.id)));
  const member = await factory('members', gymId, { householdId: household.id, status: 'active' });
  const { code } = await codes.regenerate({ gymId, actor: { kind: 'system' } }, member.id, { revision: member.revision });
  return { household, member, code: code!, version: member.checkinCodeVersion + 1 };
}

describe('gyms qr-key', () => {
  it('changes only the named gym: its old codes are refused, the new ones accepted, its PINs cleared', async () => {
    const a = await person(gymA), b = await person(gymB), beforeB = await sealedKey(gymB), beforeA = await sealedKey(gymA);
    const out = io();
    expect(await command().run([gymA, '--confirm'], out)).toBe(0);
    const printed = out.stdout.mock.calls[0]![0];
    expect(JSON.parse(printed)).toEqual({ gymId: gymA, checkinCodes: 1, pinsCleared: 1 });
    expect(out.stderr.mock.calls[0]![0]).toMatch(/check-in code changes and every household PIN is cleared/);
    const afterA = await sealedKey(gymA);
    expect(afterA).not.toBe(beforeA);
    expect(openSecret(encryptionKey, { secretClass: 'qr_key', owner: gymA }, afterA!).version).toBe('v2');
    const value = decryptSecret(encryptionKey, { secretClass: 'qr_key', owner: gymA }, afterA!);
    expect(Buffer.from(value, 'base64url').byteLength).toBe(32);
    expect(printed).not.toContain(value);
    expect(await sealedKey(gymB)).toBe(beforeB);
    expect(await codes.resolve(gymA, a.code)).toBeNull();
    const fresh = await codes.read(gymA, a.member.id);
    expect(fresh.code).not.toBe(a.code);
    expect(fresh.version).toBe(a.version);
    expect(await codes.resolve(gymA, fresh.code!)).toBe(a.member.id);
    expect(await codes.resolve(gymB, b.code)).toBe(b.member.id);
    expect(await pinHash(gymA, a.household.id)).toBeNull();
    expect(await pinHash(gymB, b.household.id)).not.toBeNull();
    const [audit] = await db.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'gym.qr_key.replaced')));
    expect(audit).toMatchObject({ actorKind: 'operator', targetType: 'gym', targetId: gymA, after: { checkinCodes: 1, pinsCleared: 1 } });
    expect(JSON.stringify(audit)).not.toContain(value);
    expect(await db.forGym(gymB, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'gym.qr_key.replaced')))).toEqual([]);
  });

  it('changes nothing without --confirm, and says what would change', async () => {
    const before = await sealedKey(gymB), out = io();
    expect(await command().run([gymB], out)).toBe(2);
    expect(out.stderr).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Nothing changed; run the same command with --confirm/));
    expect(out.stdout).not.toHaveBeenCalled();
    for (const args of [[gymB, '--yes'], [], [gymB, '--confirm', 'extra']]) {
      const usage = io();
      expect(await command().run(args, usage)).toBe(2);
      expect(usage.stderr).toHaveBeenCalledExactlyOnceWith('Usage: gyms qr-key <gym-id> --confirm');
    }
    expect(await sealedKey(gymB)).toBe(before);
  });

  it('gives a gym whose key was removed a new one, and its check-in codes and PINs work again', async () => {
    const c = await person(gymC);
    await db.forGym(gymC, (tx) => tx.update(gyms).set({ qrKey: null }).where(eq(gyms.id, gymC)));
    await expect(codes.resolve(gymC, c.code)).rejects.toThrow('Gym key is not configured');
    expect(await command().run([gymC, '--confirm'], io())).toBe(0);
    const { code } = await codes.read(gymC, c.member.id);
    expect(await codes.resolve(gymC, code!)).toBe(c.member.id);
    const secret = await gymKey(gymC);
    await db.forGym(gymC, (tx) => tx.update(households).set({ pinHash: hashHouseholdPin(secret, gymC, c.household.id, '1357') }).where(eq(households.id, c.household.id)));
    expect(verifyHouseholdPin(secret, gymC, c.household.id, '1357', await pinHash(gymC, c.household.id))).toBe(true);
  });

  it('refuses a single-gym install, an invalid ID and an unknown gym', async () => {
    const single = io();
    expect(await command('single').run([gymA, '--confirm'], single)).toBe(1);
    expect(single.stderr).toHaveBeenCalledExactlyOnceWith('Replacing a gym key requires TENANCY=multi');
    const invalid = io();
    expect(await command().run(['not-a-gym', '--confirm'], invalid)).toBe(1);
    expect(invalid.stderr).toHaveBeenCalledExactlyOnceWith('Invalid gym ID');
    const unknown = io();
    expect(await command().run([uuidv7(), '--confirm'], unknown)).toBe(1);
    expect(unknown.stderr).toHaveBeenCalledExactlyOnceWith('Gym not found');
    vi.stubEnv('APP_ENCRYPTION_KEY', '');
    try {
      const settings = io();
      expect(await createQrKeySubcommand({ mode: 'multi' }).run([gymA, '--confirm'], settings)).toBe(1);
      expect(settings.stderr).toHaveBeenCalledExactlyOnceWith("Check the install's settings: APP_ENCRYPTION_KEY must be 64 hex characters");
    } finally { vi.unstubAllEnvs(); }
  });

  it('makes a code regenerate or PIN save that read the old key answer a conflict', async () => {
    const household = await factory('households', gymD), member = await factory('members', gymD, { householdId: household.id, status: 'active' });
    const oldKey = await gymKey(gymD), stale = createCheckinCodeService({ scope: db.forGym, clock, gymKey: async () => oldKey });
    expect(await command().run([gymD, '--confirm'], io())).toBe(0);
    await expect(stale.regenerate({ gymId: gymD, actor: { kind: 'system' } }, member.id, { revision: member.revision }))
      .rejects.toBeInstanceOf(RevisionConflictError);
    const [after] = await db.forGym(gymD, (tx) => tx.select({ revision: households.revision }).from(households).where(eq(households.id, household.id)));
    expect(after!.revision).toBeGreaterThan(household.revision);
  });
});
