// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, privateLessonPackTaxRates, privateLessonTypes, RevisionConflictError } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { packsFixture } from './packs.fixture.test-helper.js';
import { createPrivatePackCatalogService } from './packs.js';

const database = useTestDatabase();

describe('private lesson pack catalog', () => {
  it('creates, edits, archives and restores a pack with its tax rates, auditing each change', async () => {
    const f = await packsFixture(database), catalog = createPrivatePackCatalogService(f.base);
    const [low, high] = [await f.factory('taxRates', f.gymId), await f.factory('taxRates', f.gymId)];
    const created = await catalog.create(f.context, { lessonTypeId: f.type.id, name: ' Ten privates ', lessons: 10, amountCents: 60000,
      currency: 'USD', expiryDays: 180, taxRateIds: [high.id, low.id] });
    expect(created).toEqual({ id: created.id, lessonTypeId: f.type.id, lessonTypeName: f.type.name, name: 'Ten privates', lessons: 10,
      amountCents: 60000, currency: 'USD', expiryDays: 180, taxRateIds: [low.id, high.id].sort(), active: true, revision: 1 });
    const edited = await catalog.update(f.context, created.id, { amountCents: 55000, taxRateIds: [low.id], revision: 1 });
    expect(edited).toMatchObject({ amountCents: 55000, taxRateIds: [low.id], revision: 2 });
    expect(await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackTaxRates).where(eq(privateLessonPackTaxRates.packId, created.id))))
      .toMatchObject([{ taxRateId: low.id }]);
    const archived = await catalog.update(f.context, created.id, { active: false, revision: 2 });
    expect(archived.active).toBe(false);
    expect((await catalog.list(f.gymId, { active: 'true' })).data.map(row => row.id)).toEqual([f.pack.id]);
    expect((await catalog.list(f.gymId, {})).pagination.total).toBe(2);
    expect(await catalog.update(f.context, created.id, { active: true, revision: 3 })).toMatchObject({ active: true, revision: 4 });
    const audits = await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, created.id)));
    expect(audits.map(row => row.action).sort()).toEqual(['privates.pack.created', 'privates.pack.updated', 'privates.pack.updated', 'privates.pack.updated']);
    expect(audits.find(row => (row.after as { amountCents?: number }).amountCents === 55000 && (row.before as { amountCents?: number }).amountCents === 60000))
      .toMatchObject({ actorUserId: f.user.id, targetType: 'private_lesson_pack' });
    expect(await catalog.get(f.gymId, created.id)).toEqual({ ...created, amountCents: 55000, taxRateIds: [low.id], revision: 4 });
  });

  it('needs an active lesson type to create a pack, move it to another type or restore it, but not to edit or archive it', async () => {
    const f = await packsFixture(database), catalog = createPrivatePackCatalogService(f.base);
    const other = await f.factory('privateLessonTypes', f.gymId, { name: 'Two-to-one', durationMinutes: 90 });
    const moved = await catalog.update(f.context, f.pack.id, { lessonTypeId: other.id, revision: 1 });
    expect(moved).toMatchObject({ lessonTypeId: other.id, lessonTypeName: 'Two-to-one' });
    expect((await catalog.list(f.gymId, { lessonTypeId: other.id })).data.map(row => row.id)).toEqual([f.pack.id]);
    await database.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: false }).where(eq(privateLessonTypes.id, f.type.id)));
    await expect(catalog.update(f.context, f.pack.id, { lessonTypeId: f.type.id, revision: 2 }))
      .rejects.toMatchObject({ details: { reason: ['lesson_type_inactive'] } });
    await expect(catalog.create(f.context, { lessonTypeId: f.type.id, name: 'Five', lessons: 5, amountCents: 1, currency: 'USD' }))
      .rejects.toMatchObject({ details: { reason: ['lesson_type_inactive'] } });
    await database.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: false }).where(eq(privateLessonTypes.id, other.id)));
    expect(await catalog.update(f.context, f.pack.id, { name: 'Renamed', revision: 2 })).toMatchObject({ name: 'Renamed', revision: 3 });
    expect(await catalog.update(f.context, f.pack.id, { active: false, revision: 3 })).toMatchObject({ active: false });
    await expect(catalog.update(f.context, f.pack.id, { active: true, revision: 4 })).rejects.toMatchObject({ details: { reason: ['lesson_type_inactive'] } });
    // The routes answer a stale revision with 409.
    await expect(catalog.update(f.context, f.pack.id, { name: 'Late', revision: 2 })).rejects.toBeInstanceOf(RevisionConflictError);
  });
});
