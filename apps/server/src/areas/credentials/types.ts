// SPDX-License-Identifier: AGPL-3.0-only
// Settings → Credentials: the gym's credential types. A type in use is archived, never deleted, and `restricted` is fixed.
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { credentialRecords, credentialSettings, credentialTypeClassTags, credentialTypes, databaseCode, forGym, revisionGuard,
  assertRevised, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import { seesRestricted, typeAudit, typeView, visibleType, type CredentialActor, type CredentialTypeRow } from './view.js';

const nameTaken = () => new AppError('conflict', 'Another credential type has this name', { reason: ['name_taken'] });
async function guardName<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (databaseCode(error) === '23505') throw nameTaken();
    throw error;
  }
}

/** A type's audit, with its check-in requirement when the change moved it. */
function withRequirement(row: CredentialTypeRow, requirement: object) {
  return Object.keys(requirement).length ? { ...typeAudit(row), requiredToCheckIn: row.requiredToCheckIn,
    checkInRequiredSince: row.checkInRequiredSince?.toISOString() ?? null } : typeAudit(row);
}

/** Each type with its class tags and whether a record names it. */
export async function typeViews(tx: Transaction, rows: readonly CredentialTypeRow[]): Promise<c.CredentialType[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const tags = await tx.select({ typeId: credentialTypeClassTags.typeId, tagId: credentialTypeClassTags.tagId }).from(credentialTypeClassTags)
    .where(inArray(credentialTypeClassTags.typeId, ids));
  const used = new Set((await tx.selectDistinct({ typeId: credentialRecords.typeId }).from(credentialRecords)
    .where(inArray(credentialRecords.typeId, ids))).map(row => row.typeId));
  return rows.map(row => typeView(row, tags.filter(tag => tag.typeId === row.id).map(tag => tag.tagId), used.has(row.id)));
}

export function createCredentialTypesService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  async function audit(tx: Transaction, actor: CredentialActor, action: string, id: string, before: unknown, after: unknown, now: Date) {
    await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action, targetType: 'credential_type',
      targetId: id, before: before ?? null, after: after ?? null, occurredAt: now, createdAt: now });
  }
  async function locked(tx: Transaction, actor: CredentialActor, id: string) {
    const [row] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, id)).for('update');
    return visibleType(actor, row);
  }
  async function one(tx: Transaction, row: CredentialTypeRow) { return { data: (await typeViews(tx, [row]))[0]! }; }
  return {
    /** By name; restricted types only for staff with `credentials.restricted`, archived ones only when asked. */
    async list(actor: CredentialActor, input: c.CredentialTypeListQuery = {}) {
      const query = c.credentialTypeListQuerySchema.parse(input);
      return scope(actor.gymId, async tx => {
        const rows = await tx.select().from(credentialTypes).where(and(
          query.includeArchived ? undefined : isNull(credentialTypes.archivedAt),
          seesRestricted(actor) ? undefined : eq(credentialTypes.restricted, false),
        )).orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
        return { data: await typeViews(tx, rows) };
      });
    },
    async create(actor: CredentialActor, input: c.CreateCredentialTypeRequest) {
      const body = c.createCredentialTypeRequestSchema.parse(input);
      if (body.restricted && !seesRestricted(actor)) throw new AppError('forbidden', 'Restricted types need the restricted permission');
      return guardName(() => scope(actor.gymId, async tx => {
        const now = clock.now();
        const [row] = await tx.insert(credentialTypes).values({ id: uuidv7(now.getTime()), gymId: actor.gymId, createdAt: now,
          name: body.name, holders: body.holders, hasNumber: body.hasNumber, expires: body.expires,
          validityMonths: body.expires ? body.validityMonths : null, restricted: body.restricted }).returning();
        await audit(tx, actor, 'credential.type.created', row!.id, null, typeAudit(row!), now);
        return one(tx, row!);
      }));
    },
    /** The core fields; `restricted` never changes, and a restricted type never takes a number. */
    async update(actor: CredentialActor, id: string, input: c.UpdateCredentialTypeRequest) {
      const { revision, ...changes } = c.updateCredentialTypeRequestSchema.parse(input);
      return guardName(() => scope(actor.gymId, async tx => {
        const before = await locked(tx, actor, id);
        if (before.restricted && changes.hasNumber) throw new AppError('invalid_request', 'A restricted type has no number', { reason: ['restricted'] });
        const expires = changes.expires ?? before.expires;
        const validityMonths = !expires ? null : changes.validityMonths !== undefined ? changes.validityMonths : before.validityMonths;
        if (!expires && changes.validityMonths) throw new AppError('invalid_request', 'Only an expiring type has a validity');
        const now = clock.now(), holders = changes.holders ?? before.holders;
        // A type that holds only staff can't be required to check in, so moving it to staff turns the requirement off;
        // one that holds members again starts it afresh, so nobody is judged from a day it covered no member.
        const requirement = !before.requiredToCheckIn ? {}
          : holders === 'staff' ? { requiredToCheckIn: false, checkInRequiredSince: null }
          : before.holders === 'staff' ? { checkInRequiredSince: now } : {};
        const guard = revisionGuard(credentialTypes.revision, revision);
        const row = assertRevised(await tx.update(credentialTypes).set({ ...changes, validityMonths, ...requirement, revision: guard.next })
          .where(and(eq(credentialTypes.id, id), guard.matches)).returning());
        await audit(tx, actor, 'credential.type.updated', id, withRequirement(before, requirement), withRequirement(row, requirement), now);
        return one(tx, row);
      }));
    },
    /** Hides the type from new records and every rule; its records stay as history. */
    async archive(actor: CredentialActor, id: string, input: { revision: number }) {
      const { revision } = c.credentialTypeRevisionRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const before = await locked(tx, actor, id), now = clock.now();
        if (before.archivedAt) throw new AppError('conflict', 'The type is already archived', { reason: ['archived'] });
        const guard = revisionGuard(credentialTypes.revision, revision);
        const row = assertRevised(await tx.update(credentialTypes).set({ archivedAt: now, revision: guard.next })
          .where(and(eq(credentialTypes.id, id), guard.matches)).returning());
        await audit(tx, actor, 'credential.type.archived', id, typeAudit(before), typeAudit(row), now);
        return one(tx, row);
      });
    },
    async restore(actor: CredentialActor, id: string, input: { revision: number }) {
      const { revision } = c.credentialTypeRevisionRequestSchema.parse(input);
      return guardName(() => scope(actor.gymId, async tx => {
        const before = await locked(tx, actor, id);
        if (!before.archivedAt) throw new AppError('conflict', 'The type is not archived', { reason: ['not_archived'] });
        // An archived type refused nobody, so a requirement still on starts afresh from the restore.
        const now = clock.now(), requirement = before.requiredToCheckIn ? { checkInRequiredSince: now } : {};
        const guard = revisionGuard(credentialTypes.revision, revision);
        const row = assertRevised(await tx.update(credentialTypes).set({ archivedAt: null, ...requirement, revision: guard.next })
          .where(and(eq(credentialTypes.id, id), guard.matches, isNotNull(credentialTypes.archivedAt))).returning());
        await audit(tx, actor, 'credential.type.restored', id, withRequirement(before, requirement), withRequirement(row, requirement), now);
        return one(tx, row);
      }));
    },
    /** Only a type no record names; its class tag links go with it. */
    async remove(actor: CredentialActor, id: string, input: { revision: number }) {
      const { revision } = c.credentialTypeRevisionRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const before = await locked(tx, actor, id);
        // The type row's lock keeps out a record added meanwhile: adding one locks the type too.
        const [used] = await tx.select({ id: credentialRecords.id }).from(credentialRecords).where(eq(credentialRecords.typeId, id)).limit(1);
        if (used) throw new AppError('conflict', 'A credential type in use is archived, not deleted', { reason: ['in_use'] });
        assertRevised(await tx.delete(credentialTypes).where(and(eq(credentialTypes.id, id), eq(credentialTypes.revision, revision))).returning());
        await audit(tx, actor, 'credential.type.deleted', id, typeAudit(before), null, clock.now());
        return { data: { id } };
      });
    },
    /** The gym's options; every one off, at revision 0, until the gym saves one. */
    async settings(gymId: string) {
      return scope(gymId, async tx => {
        const [row] = await tx.select().from(credentialSettings).where(eq(credentialSettings.gymId, gymId));
        return { data: c.credentialSettingsSchema.parse(row
          ? { dashboardTile: row.dashboardTile, staffDigest: row.staffDigest, revision: row.revision }
          : { dashboardTile: false, staffDigest: false, revision: 0 }) };
      });
    },
  };
}
export type CredentialTypesService = ReturnType<typeof createCredentialTypesService>;
