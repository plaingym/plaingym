// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { auditActor, auditEvents, databaseCode, forSystem, gyms, gymDomains, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { encryptSecret } from './secrets.js';

/** Who reserves a gym, for its `gym.created` audit row. */
export type ReserveGymActor = { kind: 'system' } | { kind: 'operator' };

/** Whether a failure is the unique hostname of `gym_domains`, found on the error or one of its causes. */
function hostnameTaken(error: unknown): boolean {
  for (let cause = error, depth = 0; cause !== null && typeof cause === 'object' && depth < 8; depth++) {
    if ('constraint_name' in cause && cause.constraint_name === 'gym_domains_hostname_key') return true;
    cause = 'cause' in cause ? cause.cause : undefined;
  }
  return false;
}

/**
 * The `details.reason` of each conflict `reserveGym` answers: another gym holds the hostname, the slug's gym has other
 * details, or the slug's gym finished its bootstrap (its first owner was set up), so a repeat grants and sends nothing.
 * The owner step answers the last one too (`alreadyCreated`), for a first owner who has no role there any more, and
 * `details_mismatch` for a gym that isn't active any more (`provisionedOwners`).
 */
export const reserveGymConflict = { hostnameTaken: 'hostname_taken', detailsMismatch: 'details_mismatch', alreadyCreated: 'already_created' } as const;
/** Whether an error is `reserveGym`'s conflict with this `details.reason`. */
export function isReserveGymConflict(error: unknown, reason: (typeof reserveGymConflict)[keyof typeof reserveGymConflict]): boolean {
  return error instanceof AppError && error.code === 'conflict' && error.details?.reason?.includes(reason) === true;
}
/** The gym's ID goes with the conflict, so a caller whose first answer was lost still learns it. */
export function alreadyCreated(gymId: string): AppError {
  return new AppError('conflict', 'This gym was already created and its first owner set up; nothing was granted or sent',
    { reason: [reserveGymConflict.alreadyCreated], gymId: [gymId] });
}
/** The audit action the owner step writes in the transaction that grants the role: the record that the owner was made. */
export const ownerProvisionedAction = 'auth.owner_provisioned';
/**
 * The users this gym's owner step already made an owner, whatever role they have now; empty until it first committed.
 * Holds the gym's row until `tx` (the gym's own context) ends, so of two owner steps the later one sees the earlier
 * one's record. `no key update`, since each may already have written a row that names the gym. A gym that isn't active
 * under that lock (suspended or deleted since it was reserved) is the conflict `reserveGym` answers for one.
 */
export async function provisionedOwners(tx: Transaction, gymId: string): Promise<readonly (string | null)[]> {
  const [gym] = await tx.select({ status: gyms.status }).from(gyms).where(eq(gyms.id, gymId)).for('no key update');
  if (gym?.status !== 'active')
    throw new AppError('conflict', 'This gym is no longer active; nothing was granted or sent', { reason: [reserveGymConflict.detailsMismatch] });
  const rows = await tx.select({ userId: auditEvents.targetId }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, ownerProvisionedAction)));
  return rows.map((row) => row.userId);
}

/** A gym's random 32-byte QR check-in key, `sealed` under the install key for `gyms.qr_key_encrypted`. */
export function newGymKey(key: Buffer, gymId: string): { sealed: string; value: Buffer } {
  const value = randomBytes(32);
  return { sealed: encryptSecret(key, { secretClass: 'qr_key', owner: gymId }, value.toString('base64url')), value };
}

/**
 * The slug and normalized owner email identify a retry of this bootstrap only, until `finishGymBootstrap` marks it
 * finished: a repeat of a finished bootstrap is a conflict. A hostname another gym holds is a conflict, and the
 * transaction leaves no gym row. `actor` defaults to the system. `checkHostname` throws for a hostname no new gym may
 * take, which leaves no gym row either; a retry of a gym reserved with one earlier still resumes.
 */
export async function reserveGym(input: {
  name: string; slug: string; hostname: string; ownerEmail: string; timezone: string; currency: string;
}, options: { system: typeof forSystem; clock: Clock; key: Buffer; actor?: ReserveGymActor; checkHostname?: (hostname: string) => void }) {
  try {
    return await reserve(input, options);
  } catch (error) {
    if (databaseCode(error) === '23505' && hostnameTaken(error))
      throw new AppError('conflict', 'Another gym already uses this hostname', { reason: [reserveGymConflict.hostnameTaken] });
    throw error;
  }
}
/**
 * Marks a reserved gym's bootstrap finished, once its first owner was set up or the owner step answered
 * `alreadyCreated`: an identical create sent later answers a conflict instead of sending a sign-in link again. A gym reserved before the marker existed resumes once more, which
 * writes it; like every resume, that grants nothing to an owner already made (`provisionedOwners`).
 */
export async function finishGymBootstrap(gymId: string, options: { system: typeof forSystem; clock: Clock }) {
  await options.system(async (tx) => {
    const [gym] = await tx.select({ settings: gyms.settings }).from(gyms).where(eq(gyms.id, gymId)).for('update');
    if (!gym) throw new AppError('not_found', 'Not found');
    const settings = gym.settings as { bootstrapFinishedAt?: unknown };
    if (typeof settings.bootstrapFinishedAt === 'string') return;
    await tx.update(gyms).set({ settings: { ...settings, bootstrapFinishedAt: options.clock.now().toISOString() } }).where(eq(gyms.id, gymId));
  });
}
async function reserve(input: Parameters<typeof reserveGym>[0], options: Parameters<typeof reserveGym>[1]) {
  return options.system(async (tx) => {
    const id = uuidv7();
    const [created] = await tx.insert(gyms).values({ id, name: input.name, slug: input.slug, timezone: input.timezone, currency: input.currency,
      settings: { bootstrapOwnerEmail: input.ownerEmail },
      qrKey: newGymKey(options.key, id).sealed,
      createdAt: options.clock.now(), updatedAt: options.clock.now(),
    }).onConflictDoNothing({ target: gyms.slug }).returning({ id: gyms.id });
    if (created) {
      options.checkHostname?.(input.hostname);
      await tx.insert(gymDomains).values({ gymId: created.id, hostname: input.hostname, kind: 'default', verifiedAt: options.clock.now() });
      // System context creates the gym; its ID scopes the audit in the same transaction.
      await tx.execute(sql`select set_config('app.gym_id', ${created.id}, true)`);
      await writeAudit(tx, { gymId: created.id, ...auditActor(options.actor ?? { kind: 'system' }), action: 'gym.created', targetType: 'gym', targetId: created.id, occurredAt: options.clock.now() });
      return created.id;
    }
    const [existing] = await tx.select({ id: gyms.id, name: gyms.name, timezone: gyms.timezone, currency: gyms.currency, status: gyms.status, settings: gyms.settings })
      .from(gyms).where(eq(gyms.slug, input.slug));
    const [domain] = existing ? await tx.select({ gymId: gymDomains.gymId }).from(gymDomains).where(eq(gymDomains.hostname, input.hostname)) : [];
    const settings = existing?.settings as { bootstrapOwnerEmail?: unknown; bootstrapFinishedAt?: unknown } | undefined;
    if (!existing || existing.status !== 'active' || existing.name !== input.name || existing.timezone !== input.timezone
      || existing.currency !== input.currency || settings?.bootstrapOwnerEmail !== input.ownerEmail || domain?.gymId !== existing.id)
      throw new AppError('conflict', 'Gym details do not match the original bootstrap', { reason: [reserveGymConflict.detailsMismatch] });
    if (typeof settings?.bootstrapFinishedAt === 'string') throw alreadyCreated(existing.id);
    return existing.id;
  });
}
