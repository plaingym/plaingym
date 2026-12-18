// SPDX-License-Identifier: AGPL-3.0-only
// Promotion and coaching requirements: a type's options, the checks the ranks and schedule services run, the audited
// staff override, and the read of classes whose coach no longer meets a requirement.
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import {
  assertRevised, classSessions, classSessionTags, classTags, credentialTypeClassTags, credentialTypes, forGym, revisionGuard,
  staffRoles, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError, type Clock, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { readHolderStandings } from './holders.query.js';
import { credentialDay, isHeld } from './state.js';
import { typeViews } from './types.js';
import { seesRestricted, typeAudit, visibleType, type CredentialActor, type CredentialTypeRow } from './view.js';

/** A required type, as a check names it. */
export type RequiredType = Pick<CredentialTypeRow, 'id' | 'name' | 'restricted'>;
const requiredColumns = { id: credentialTypes.id, name: credentialTypes.name, restricted: credentialTypes.restricted };
const byName = (a: RequiredType, b: RequiredType) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The gym-zone day a class is judged on: the day it starts, so a class already held keeps the standing it had then. */
export function classDay(startsAt: Date, timezone: string): string {
  return credentialDay(startsAt, timezone);
}

/** The types the gym requires for promotion: on, not archived, and holding members. */
export async function promotionRequiredTypes(tx: Transaction): Promise<RequiredType[]> {
  return tx.select(requiredColumns).from(credentialTypes).where(and(eq(credentialTypes.requiredForPromotion, true),
    isNull(credentialTypes.archivedAt), ne(credentialTypes.holders, 'staff'))).orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
}

/**
 * The required types each member doesn't hold current (or expiring) on `day`, restricted ones included: a requirement
 * binds whoever reads it. Only records issued on or before `day` (or without an issue date) count, so a backdated
 * promotion is judged as of its day. Members with every type held are absent; an empty map when nothing is required.
 */
export async function unmetPromotionRequirements(tx: Transaction, input: { memberIds: readonly string[]; day: string; types?: readonly RequiredType[] }) {
  const types = input.types ?? await promotionRequiredTypes(tx), unmet = new Map<string, RequiredType[]>();
  if (!types.length || !input.memberIds.length) return { types, unmet };
  // A backdated promotion counts only the records issued by its day.
  const standings = await readHolderStandings(tx, { today: input.day, memberIds: input.memberIds, typeIds: types.map(type => type.id),
    includeRestricted: true, asOfDay: true });
  for (const memberId of new Set(input.memberIds)) {
    const missing = types.filter(type => !isHeld(standings.get({ kind: 'member', id: memberId }, type.id).state));
    if (missing.length) unmet.set(memberId, missing);
  }
  return { types, unmet };
}

/** Every coaching requirement that is on and not archived, on a type that holds staff, with the class tags it covers. */
async function coachingRules(tx: Transaction) {
  const types = await tx.select({ ...requiredColumns, requiredToCoach: credentialTypes.requiredToCoach }).from(credentialTypes)
    .where(and(ne(credentialTypes.requiredToCoach, 'off'), isNull(credentialTypes.archivedAt), ne(credentialTypes.holders, 'members')))
    .orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
  const tagged = types.some(type => type.requiredToCoach === 'tags') ? await tx.select({ typeId: credentialTypeClassTags.typeId,
    tagId: credentialTypeClassTags.tagId }).from(credentialTypeClassTags)
    .where(inArray(credentialTypeClassTags.typeId, types.filter(type => type.requiredToCoach === 'tags').map(type => type.id))) : [];
  const tagsOf = new Map<string, Set<string>>();
  for (const row of tagged) tagsOf.set(row.typeId, (tagsOf.get(row.typeId) ?? new Set()).add(row.tagId));
  return {
    any: types.length > 0,
    /** The types a class with these tags requires of its coach. */
    forTags: (tagIds: readonly string[]): RequiredType[] => types.filter(type => type.requiredToCoach === 'all'
      || tagIds.some(tagId => tagsOf.get(type.id)?.has(tagId))).map(({ id, name, restricted }) => ({ id, name, restricted })),
  };
}

/**
 * The types a class with `tagIds` requires that `coachId` (a staff profile, whose linked member's records count too)
 * doesn't hold current on `day`. With `previous` (the same coach on the class's earlier tags), only the types the change
 * newly requires are checked: a requirement the coach already failed was refused or overridden when it was set.
 */
export async function unmetCoachRequirements(tx: Transaction, input: { coachId: string | null; tagIds: readonly string[]; day: string;
  previous?: { coachId: string | null; tagIds: readonly string[] } }): Promise<RequiredType[]> {
  if (!input.coachId) return [];
  const rules = await coachingRules(tx);
  if (!rules.any) return [];
  const before = input.previous?.coachId === input.coachId ? new Set(rules.forTags(input.previous.tagIds).map(type => type.id)) : new Set<string>();
  const types = rules.forTags(input.tagIds).filter(type => !before.has(type.id));
  if (!types.length) return [];
  const holder = { kind: 'staff', id: input.coachId } as const;
  const standings = await readHolderStandings(tx, { today: input.day, staffProfileIds: [input.coachId], typeIds: types.map(type => type.id),
    includeRestricted: true });
  return types.filter(type => !isHeld(standings.get(holder, type.id).state));
}

/** A class session as the coaching requirement judges it. */
export interface CoachedSession { readonly id: string; readonly coachId: string; readonly startsAt: Date }
/** A type a session's coach doesn't hold on its day, with the standing they have instead. */
export interface UnmetCoachType { readonly type: RequiredType; readonly state: c.CredentialState }

/**
 * The batch form of `unmetCoachRequirements`, the one rule the class badge and the staff digest share: for each session,
 * the types its tags require that its coach (a staff profile, whose linked member's records count too) doesn't hold
 * current on the session's own gym-zone day. Sessions with every type held are absent. Without `restricted`, restricted
 * types are left out, as for a reader who may not see them. With `today` (the gym's calendar day), a session on an earlier
 * day is judged as the records stood then (`asOfDay`).
 */
export async function unmetCoachingBySession(tx: Transaction, sessions: readonly CoachedSession[],
  options: { timezone: string; restricted: boolean; today?: string }): Promise<Map<string, UnmetCoachType[]>> {
  const out = new Map<string, UnmetCoachType[]>();
  if (!sessions.length) return out;
  const rules = await coachingRules(tx);
  if (!rules.any) return out;
  const tags = new Map<string, string[]>();
  for (const ids of chunks(sessions.map(session => session.id)))
    for (const row of await tx.select({ sessionId: classSessionTags.sessionId, tagId: classSessionTags.tagId }).from(classSessionTags)
      .where(inArray(classSessionTags.sessionId, ids))) tags.set(row.sessionId, [...tags.get(row.sessionId) ?? [], row.tagId]);
  const byDay = new Map<string, CoachedSession[]>();
  for (const session of sessions) {
    const day = classDay(session.startsAt, options.timezone);
    byDay.set(day, [...byDay.get(day) ?? [], session]);
  }
  for (const [day, group] of byDay) {
    const required = new Map(group.map(session => [session.id,
      rules.forTags(tags.get(session.id) ?? []).filter(type => options.restricted || !type.restricted)]));
    const typeIds = [...new Set([...required.values()].flat().map(type => type.id))];
    if (!typeIds.length) continue;
    // A class already held is judged as the records stood on its day: one issued since doesn't count for it.
    const standings = await readHolderStandings(tx, { today: day, staffProfileIds: [...new Set(group.map(session => session.coachId))],
      typeIds, includeRestricted: options.restricted, ...options.today !== undefined && day < options.today ? { asOfDay: true } : {} });
    for (const session of group) {
      const unmet = required.get(session.id)!.map(type => ({ type, state: standings.get({ kind: 'staff', id: session.coachId }, type.id).state }))
        .filter(entry => !isHeld(entry.state));
      if (unmet.length) out.set(session.id, unmet);
    }
  }
  return out;
}
function chunks<T>(values: readonly T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < values.length; start += size) out.push(values.slice(start, start + size));
  return out;
}

async function actorRoles(tx: Transaction, context: MutationContext): Promise<StaffRole[]> {
  if (context.actor.kind !== 'user') return [];
  return (await tx.select({ role: staffRoles.role }).from(staffRoles)
    .where(and(eq(staffRoles.gymId, context.gymId), eq(staffRoles.userId, context.actor.userId)))).map(row => row.role as StaffRole);
}

/**
 * Applies a requirement's outcome inside the caller's transaction. Nothing unmet: nothing happens. Unmet without a
 * reason: refused (`conflict`, reason `credential_requirement`), naming only the types the actor may read. Unmet with a
 * reason: the change goes through and an audit row records the override and the unmet types. Returns the reason the
 * override used, else null. A promotion's reason is about a member, so its caller stores it on the promotion, which the
 * member's erasure clears, and the audit says only that there was one. A coach's names no member and a class has no
 * column for it, so the audit keeps it.
 */
export async function enforceRequirement(tx: Transaction, context: MutationContext, input: {
  unmet: readonly RequiredType[]; overrideReason: string | undefined; requirement: 'promotion' | 'coach'; now: Date;
  target: { type: string; id: string }; subject: Record<string, unknown>;
}): Promise<string | null> {
  if (!input.unmet.length) return null;
  const reason = input.overrideReason?.trim();
  if (!reason) {
    const sees = seesRestricted({ roles: await actorRoles(tx, context) });
    const named = [...input.unmet].sort(byName).filter(type => sees || !type.restricted).map(type => type.name);
    const unnamed = named.length < input.unmet.length;
    throw new AppError('conflict', input.requirement === 'promotion'
      ? 'The member does not hold a credential required for promotion' : 'The coach does not meet this class\'s credential requirements',
    { reason: [c.credentialRequirementRefusal], typeNames: named, ...(unnamed ? { unnamed: ['true'] } : {}) });
  }
  await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
    ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}), action: 'credential.requirement_overridden',
    targetType: input.target.type, targetId: input.target.id, before: null,
    after: { requirement: input.requirement, ...(input.requirement === 'promotion' ? { hasReason: true } : { reason }),
      typeIds: input.unmet.map(type => type.id).sort(), ...input.subject },
    occurredAt: input.now, createdAt: input.now });
  return reason;
}

/**
 * Inside the change's transaction, wherever a coach is set (a class template, a session, a coach swap, taking cover):
 * refuses a coach who doesn't meet the class's coaching requirements on `day`, unless staff give a reason, which is
 * audited on the class. Nothing happens without a coach or a requirement.
 */
export async function assertCoachCredentials(tx: Transaction, context: MutationContext, input: {
  coachId: string | null; tagIds: readonly string[]; day: string; previous?: { coachId: string | null; tagIds: readonly string[] };
  overrideReason: string | undefined; now: Date; target: { type: 'template' | 'session'; id: string };
}) {
  const unmet = await unmetCoachRequirements(tx, input);
  await enforceRequirement(tx, context, { unmet, overrideReason: input.overrideReason, requirement: 'coach', now: input.now,
    target: { type: 'schedule', id: input.target.id }, subject: { classKind: input.target.type, classId: input.target.id, coachId: input.coachId } });
}

export function createCredentialRequirementsService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  return {
    /**
     * Sets a type's promotion and coaching requirements; a restricted type only for staff who may read it. Promotion
     * needs a type that holds members and coaching one that holds staff; each named class tag must be the gym's.
     */
    async setRequirements(actor: CredentialActor, typeId: string, input: c.CredentialTypeRequirementsRequest) {
      const { revision, requiredForPromotion, requiredToCoach, classTagIds } = c.credentialTypeRequirementsRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const [locked] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, typeId)).for('update');
        const before = visibleType(actor, locked), now = clock.now();
        // Each named tag must be the gym's before anything else is judged, so another gym's tag always answers 404.
        // A key-share lock keeps each tag from being deleted before its pair is inserted (a foreign key error otherwise).
        if (classTagIds.length && (await tx.select({ id: classTags.id }).from(classTags).where(inArray(classTags.id, classTagIds))
          .for('key share')).length !== classTagIds.length)
          throw new AppError('not_found', 'Class tag not found');
        if (classTagIds.length && requiredToCoach !== 'tags')
          throw new AppError('invalid_request', 'Class tags apply only to a requirement for tagged classes', { reason: ['tags'] });
        if (requiredForPromotion && before.holders === 'staff')
          throw new AppError('invalid_request', 'A promotion requirement needs a type that holds members', { reason: ['holders'] });
        if (requiredToCoach !== 'off' && before.holders === 'members')
          throw new AppError('invalid_request', 'A coaching requirement needs a type that holds staff', { reason: ['holders'] });
        const beforeTags = (await tx.select({ tagId: credentialTypeClassTags.tagId }).from(credentialTypeClassTags)
          .where(eq(credentialTypeClassTags.typeId, typeId))).map(row => row.tagId).sort();
        const guard = revisionGuard(credentialTypes.revision, revision);
        const row = assertRevised(await tx.update(credentialTypes).set({ requiredForPromotion, requiredToCoach, revision: guard.next })
          .where(and(eq(credentialTypes.id, typeId), guard.matches)).returning());
        await tx.delete(credentialTypeClassTags).where(eq(credentialTypeClassTags.typeId, typeId));
        if (classTagIds.length) await tx.insert(credentialTypeClassTags)
          .values(classTagIds.map(tagId => ({ gymId: actor.gymId, typeId, tagId, createdAt: now })));
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.type.updated',
          targetType: 'credential_type', targetId: typeId,
          before: { ...typeAudit(before), requiredForPromotion: before.requiredForPromotion, requiredToCoach: before.requiredToCoach, classTagIds: beforeTags },
          after: { ...typeAudit(row), requiredForPromotion, requiredToCoach, classTagIds: [...classTagIds].sort() }, occurredAt: now, createdAt: now });
        return { data: (await typeViews(tx, [row]))[0]! };
      });
    },
    /**
     * The named classes that are scheduled, have a coach, and whose coach doesn't hold current a type the class requires,
     * each judged on its own day in the gym's zone. A lapse never removes the coach. A
     * session not in the gym answers 404.
     */
    async coachLapses(actor: CredentialActor, input: c.CoachLapsesRequest): Promise<{ data: { lapses: c.CoachLapse[] } }> {
      const ids = [...new Set(c.coachLapsesRequestSchema.parse(input).sessionIds)];
      return scope(actor.gymId, async tx => {
        const sessions = ids.length ? await tx.select({ id: classSessions.id, coachId: classSessions.coachId, startsAt: classSessions.startsAt,
          status: classSessions.status }).from(classSessions).where(inArray(classSessions.id, ids)) : [];
        if (sessions.length < ids.length) throw new AppError('not_found', 'Session not found');
        const coached = sessions.flatMap(session => session.status === 'scheduled' && session.coachId
          ? [{ id: session.id, coachId: session.coachId, startsAt: session.startsAt }] : []);
        // Every type counts toward a lapse; the ones the reader may not see are only counted as unnamed.
        const unmetBySession = await unmetCoachingBySession(tx, coached, { timezone: actor.timezone, restricted: true,
          today: credentialDay(clock.now(), actor.timezone) });
        const sees = seesRestricted(actor), lapses: c.CoachLapse[] = [];
        for (const session of coached) {
          const unmet = unmetBySession.get(session.id);
          if (!unmet) continue;
          const shown = unmet.filter(entry => sees || !entry.type.restricted);
          lapses.push({ sessionId: session.id, coachId: session.coachId, unnamed: shown.length < unmet.length,
            types: shown.map(entry => ({ typeId: entry.type.id, typeName: entry.type.name, state: entry.state })) });
        }
        const order = new Map(ids.map((id, index) => [id, index]));
        return { data: { lapses: lapses.sort((a, b) => order.get(a.sessionId)! - order.get(b.sessionId)!) } };
      });
    },
  };
}
export type CredentialRequirementsService = ReturnType<typeof createCredentialRequirementsService>;
