// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { forGym, gyms, households, members, revisionGuard, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { decryptSecret } from '../../core/secrets.js';
import { newGymKey } from '../../core/tenancy-bootstrap.js';
import { deriveCheckinCode, hashCheckinCode } from '../members/checkin-code.js';

/** The gym's random 32-byte key, stored encrypted in `gyms.qr_key_encrypted` and restored with the gym.
 * Callers derive their own values with a domain-separated HMAC (household PINs, check-in codes). */
export type GymKeyResolver = (gymId: string) => Promise<Uint8Array>;
export function createGymKeyResolver(options: { key: Buffer; scope?: typeof forGym }): GymKeyResolver {
  const scope = options.scope ?? forGym;
  return async (gymId) => {
    const stored = await scope(gymId, async (tx) => (await tx.select({ qrKey: gyms.qrKey }).from(gyms).where(eq(gyms.id, gymId)))[0]?.qrKey);
    // Fail closed: a missing or short key must never fall back to a weaker secret.
    if (!stored) throw new AppError('unavailable', 'Gym key is not configured');
    const value = Buffer.from(decryptSecret(options.key, { secretClass: 'qr_key', owner: gymId }, stored), 'base64url');
    if (value.byteLength < 32) throw new AppError('unavailable', 'Gym key is not configured');
    return value;
  };
}

/** What replacing a gym's key changed: check-in codes given a new value, household PINs cleared. */
export interface GymKeyReplacement { gymId: string; checkinCodes: number; pinsCleared: number }
/**
 * Gives one gym a new random key, made and stored as gym creation does, also when its key was removed. In the same
 * transaction, each member's active check-in code is stored again under the new key at its current version (the old
 * code stops working, the code the member's portal shows now works) and every household PIN is cleared, since a PIN's
 * hash can't be made again without the PIN. Revoked codes stay revoked. The key itself is never returned or audited.
 * Each request reads the key from the database, so running app processes use the new one at once.
 */
export function createGymKeyReplacer(options: { key: Buffer; scope?: typeof forGym; clock?: Clock }) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return async (gymId: string): Promise<GymKeyReplacement> => {
    const { sealed, value } = newGymKey(options.key, gymId);
    return scope(gymId, async (tx) => {
      const [gym] = await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
      if (!gym) throw new AppError('not_found', 'Gym not found');
      const now = clock.now();
      await tx.update(gyms).set({ qrKey: sealed, updatedAt: now }).where(eq(gyms.id, gymId));
      const live = and(eq(members.gymId, gymId), isNull(members.anonymizedAt));
      const coded = await tx.select({ id: members.id, version: members.checkinCodeVersion }).from(members)
        .where(and(live, isNotNull(members.checkinCodeHash))).for('update');
      for (const member of coded)
        await tx.update(members).set({ checkinCodeHash: hashCheckinCode(deriveCheckinCode(value, gymId, member.id, member.version)) })
          .where(eq(members.id, member.id));
      // A code regenerate or PIN save reads the key before its own transaction. Every member and household gets a new
      // revision, so one that read the old key before this commit answers a conflict instead of storing a value made with
      // it. The guards' expected values are unused.
      await tx.update(members).set({ revision: revisionGuard(members.revision, 0).next }).where(live);
      await tx.update(households).set({ revision: revisionGuard(households.revision, 0).next })
        .where(and(eq(households.gymId, gymId), isNull(households.pinHash)));
      const cleared = await tx.update(households).set({ pinHash: null, pinFailedCount: 0, pinLockedUntil: null, pinFailedAt: null,
        revision: revisionGuard(households.revision, 0).next }).where(and(eq(households.gymId, gymId), isNotNull(households.pinHash)))
        .returning({ id: households.id });
      const result = { gymId, checkinCodes: coded.length, pinsCleared: cleared.length };
      await writeAudit(tx, { gymId, actorKind: 'operator', action: 'gym.qr_key.replaced', targetType: 'gym', targetId: gymId,
        after: { checkinCodes: result.checkinCodes, pinsCleared: result.pinsCleared }, occurredAt: now, createdAt: now });
      return result;
    });
  };
}
