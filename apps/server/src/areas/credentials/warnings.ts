// SPDX-License-Identifier: AGPL-3.0-only
// Credential warnings: a type's warn option, and one batch read of the warnings of the holders a staff screen shows.
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { assertRevised, credentialTypes, forGym, members, revisionGuard, staffProfiles, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import { readHolderStandings, type CredentialHolderKey } from './holders.query.js';
import { credentialDay } from './state.js';
import { typeViews } from './types.js';
import { seesRestricted, typeAudit, visibleType, type CredentialActor, type CredentialTypeRow } from './view.js';

/** Whether a holder can hold a type, as adding a record decides: a member linked to a staff profile takes staff types too, and the reverse. */
export function typeApplies(type: Pick<CredentialTypeRow, 'holders'>, holder: { kind: 'member' | 'staff'; linked: boolean }): boolean {
  if (type.holders === 'both') return true;
  return holder.kind === (type.holders === 'members' ? 'member' : 'staff') || holder.linked;
}

export function createCredentialWarningsService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  return {
    /** Turns a type's warnings on or off; a restricted type only for staff who may read it. */
    async setWarn(actor: CredentialActor, typeId: string, input: c.CredentialTypeWarnRequest) {
      const { revision, warn } = c.credentialTypeWarnRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const [locked] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, typeId)).for('update');
        const before = visibleType(actor, locked), now = clock.now();
        const guard = revisionGuard(credentialTypes.revision, revision);
        const row = assertRevised(await tx.update(credentialTypes).set({ warn, revision: guard.next })
          .where(and(eq(credentialTypes.id, typeId), guard.matches)).returning());
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.type.updated',
          targetType: 'credential_type', targetId: typeId, before: { ...typeAudit(before), warn: before.warn },
          after: { ...typeAudit(row), warn: row.warn }, occurredAt: now, createdAt: now });
        return { data: (await typeViews(tx, [row]))[0]! };
      });
    },
    /**
     * The warnings of the named members and staff profiles on the gym's day: for each type with warn on, not archived and
     * readable by the actor, every holder who can hold it and doesn't hold a current record of it. A holder not found in the
     * gym answers 404 (`not_found`); an erased member has none.
     */
    async read(actor: CredentialActor, input: c.CredentialWarningsRequest): Promise<{ data: c.CredentialWarnings }> {
      const body = c.credentialWarningsRequestSchema.parse(input), today = credentialDay(clock.now(), actor.timezone);
      return scope(actor.gymId, async tx => {
        const memberIds = [...new Set(body.memberIds)], profileIds = [...new Set(body.staffProfileIds)];
        // Every named holder must be the gym's own: another gym's ID answers 404, as on every route that names one.
        const memberRows = memberIds.length ? await tx.select({ id: members.id, anonymizedAt: members.anonymizedAt }).from(members)
          .where(inArray(members.id, memberIds)) : [];
        const profiles = profileIds.length ? new Map((await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId })
          .from(staffProfiles).where(inArray(staffProfiles.id, profileIds))).map(row => [row.id, row.memberId])) : new Map<string, string | null>();
        if (memberRows.length < memberIds.length || profiles.size < profileIds.length) throw new AppError('not_found', 'Holder not found');
        const restricted = seesRestricted(actor);
        const types = await tx.select().from(credentialTypes).where(and(eq(credentialTypes.warn, true), isNull(credentialTypes.archivedAt),
          restricted ? undefined : eq(credentialTypes.restricted, false))).orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
        if (!types.length || (!memberIds.length && !profileIds.length)) return { data: { today, warnings: [] } };
        // An erased member holds no credentials, so has no warnings.
        const found = new Set(memberRows.filter(row => !row.anonymizedAt).map(row => row.id));
        const linkedMembers = found.size ? new Set((await tx.select({ memberId: staffProfiles.memberId }).from(staffProfiles)
          .where(inArray(staffProfiles.memberId, [...found]))).map(row => row.memberId)) : new Set<string | null>();
        const holders = [
          ...memberIds.filter(id => found.has(id)).map(id => ({ key: { kind: 'member', id } as CredentialHolderKey, linked: linkedMembers.has(id) })),
          ...profileIds.filter(id => profiles.has(id)).map(id => ({ key: { kind: 'staff', id } as CredentialHolderKey, linked: profiles.get(id) !== null })),
        ];
        const standings = await readHolderStandings(tx, { today, typeIds: types.map(type => type.id), includeRestricted: restricted,
          memberIds: holders.filter(holder => holder.key.kind === 'member').map(holder => holder.key.id),
          staffProfileIds: holders.filter(holder => holder.key.kind === 'staff').map(holder => holder.key.id) });
        const warnings: c.CredentialWarning[] = [];
        for (const holder of holders) for (const type of types) {
          if (!typeApplies(type, { kind: holder.key.kind, linked: holder.linked })) continue;
          const standing = standings.get(holder.key, type.id);
          if (standing.state === 'current') continue;
          warnings.push({ holder: holder.key.kind, holderId: holder.key.id, typeId: type.id, typeName: type.name, state: standing.state,
            expiresOn: standing.record?.expiresOn ?? null });
        }
        return { data: { today, warnings } };
      });
    },
  };
}
export type CredentialWarningsService = ReturnType<typeof createCredentialWarningsService>;
