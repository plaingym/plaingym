// SPDX-License-Identifier: AGPL-3.0-only
// The check-in requirement: a type's option, and the shortfall the kiosk and staff check-in judge on the gym's day.
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { assertRevised, credentialRecords, credentialTypes, forGym, members, revisionGuard, staffProfiles, writeAudit,
  type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { addDays, localDate } from '@plaingym/shared/time';
import { clock as systemClock } from '../../core/clock.js';
import { readGymTimezone } from '../settings/settings.js';
import { bestRecord, expiringWindowDays, isHeld } from './state.js';
import { typeViews } from './types.js';
import { typeAudit, visibleType, type CredentialActor } from './view.js';

/** A required type an active member doesn't hold on a day, and from which gym day it refuses their check-in. */
export interface CheckinShortfall {
  readonly typeId: string;
  readonly typeName: string;
  readonly restricted: boolean;
  /** The first gym day the member's grace counts from: the later of the day the requirement turned on and the day after
   * their latest record expired (the day they joined when they never held it). */
  readonly lackingSince: string;
  /** `lackingSince` plus the type's grace days: from this day on check-in is refused. */
  readonly refusedFrom: string;
  /** Whether `day` is past the grace period. */
  readonly refused: boolean;
}

/** The types a member must hold to check in: required, not archived, and holding members. */
const requiredWhere = and(eq(credentialTypes.requiredToCheckIn, true), isNull(credentialTypes.archivedAt),
  inArray(credentialTypes.holders, ['members', 'both']));

/** Whether the gym requires any credential to check in; one indexed read, so a gym without one pays nothing more. */
export async function hasCheckinRequirement(tx: Transaction): Promise<boolean> {
  return (await tx.select({ id: credentialTypes.id }).from(credentialTypes).where(requiredWhere).limit(1)).length > 0;
}

/**
 * The required types the member lacks on `day` (a gym-zone date), in the caller's `forGym` transaction. Only active
 * members are covered; an erased or missing member, or one in any other status, has none. A member's records include
 * those on a staff profile linked to them, as everywhere a holder's standing is read. A pending submission isn't held.
 */
export async function checkinShortfalls(tx: Transaction, input: { memberId: string; day: string; timezone: string }): Promise<CheckinShortfall[]> {
  const types = await tx.select({ id: credentialTypes.id, name: credentialTypes.name, restricted: credentialTypes.restricted, expires: credentialTypes.expires,
    graceDays: credentialTypes.checkInGraceDays, since: credentialTypes.checkInRequiredSince }).from(credentialTypes).where(requiredWhere)
    .orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
  if (!types.length) return [];
  const [member] = await tx.select({ status: members.status, createdAt: members.createdAt, anonymizedAt: members.anonymizedAt })
    .from(members).where(eq(members.id, input.memberId));
  if (!member || member.anonymizedAt || member.status !== 'active') return [];
  const profiles = (await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.memberId, input.memberId))).map(row => row.id);
  const records = await tx.select({ id: credentialRecords.id, typeId: credentialRecords.typeId, status: credentialRecords.status,
    expiresOn: credentialRecords.expiresOn, createdAt: credentialRecords.createdAt }).from(credentialRecords)
    .where(and(inArray(credentialRecords.typeId, types.map(type => type.id)), or(eq(credentialRecords.memberId, input.memberId),
      profiles.length ? inArray(credentialRecords.staffProfileId, profiles) : undefined)));
  const joined = localDate(member.createdAt, input.timezone), out: CheckinShortfall[] = [];
  for (const type of types) {
    const own = records.filter(record => record.typeId === type.id);
    if (isHeld(bestRecord(own, input.day, { windowDays: expiringWindowDays, expires: type.expires }).state)) continue;
    // Not held, so every accepted record with an expiry date has expired: grace runs from the day after the latest.
    const expiries = own.flatMap(record => record.status === 'current' && record.expiresOn ? [record.expiresOn] : []).sort();
    const latest = expiries.at(-1);
    // The database keeps when a requirement turned on while it is on; join day alone is the fallback.
    const since = type.since ? localDate(type.since, input.timezone) : joined;
    // Grace counts from the day after the latest expiry, else the join day, but never from before the requirement turned
    // on, so turning it on refuses nobody at once (`docs/credentials.md`).
    const start = latest ? addDays(latest, 1) : joined;
    const lackingSince = since > start ? since : start;
    const refusedFrom = addDays(lackingSince, type.graceDays);
    out.push({ typeId: type.id, typeName: type.name, restricted: type.restricted, lackingSince, refusedFrom, refused: input.day >= refusedFrom });
  }
  return out;
}

/**
 * The shortfalls that refuse a member's check-in on the gym's day at `at`, in the caller's `forGym` transaction. A gym
 * without a requirement answers none after one read; the gym's zone is read only when it has one.
 */
export async function checkinRefusals(tx: Transaction, input: { gymId: string; memberId: string; at: Date }): Promise<CheckinShortfall[]> {
  if (!await hasCheckinRequirement(tx)) return [];
  const timezone = await readGymTimezone(tx, input.gymId);
  return (await checkinShortfalls(tx, { memberId: input.memberId, day: localDate(input.at, timezone), timezone })).filter(item => item.refused);
}

export function createCredentialCheckinService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  return {
    /**
     * Turns a type's check-in requirement on or off and sets its grace period. Turning it on records when, so a member who
     * never held the type gets their grace from then; turning it off clears that. Only a type that holds members takes it.
     */
    async setCheckin(actor: CredentialActor, typeId: string, input: c.CredentialTypeCheckinRequest) {
      const body = c.credentialTypeCheckinRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const [locked] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, typeId)).for('update');
        const before = visibleType(actor, locked), now = clock.now();
        if (body.requiredToCheckIn && before.holders === 'staff')
          throw new AppError('invalid_request', 'Only a type that holds members can be required to check in', { requiredToCheckIn: ['staff_type'] });
        const since = body.requiredToCheckIn ? before.requiredToCheckIn && before.checkInRequiredSince ? before.checkInRequiredSince : now : null;
        const guard = revisionGuard(credentialTypes.revision, body.revision);
        const row = assertRevised(await tx.update(credentialTypes).set({ requiredToCheckIn: body.requiredToCheckIn,
          checkInGraceDays: body.checkInGraceDays, checkInRequiredSince: since, revision: guard.next })
          .where(and(eq(credentialTypes.id, typeId), guard.matches)).returning());
        const option = (value: typeof row) => ({ requiredToCheckIn: value.requiredToCheckIn, checkInGraceDays: value.checkInGraceDays,
          checkInRequiredSince: value.checkInRequiredSince?.toISOString() ?? null });
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.type.updated',
          targetType: 'credential_type', targetId: typeId, before: { ...typeAudit(before), ...option(before) },
          after: { ...typeAudit(row), ...option(row) }, occurredAt: now, createdAt: now });
        return { data: (await typeViews(tx, [row]))[0]! };
      });
    },
  };
}
export type CredentialCheckinService = ReturnType<typeof createCredentialCheckinService>;
