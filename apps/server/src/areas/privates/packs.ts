// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { assertRevised, forGym, privateLessonPacks, privateLessonPackTaxRates, privateLessonTypes, revisionGuard, uuidv7,
  type Transaction } from '@plaingym/db';
import { AppError, createTranslator } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import { lockGymCurrency } from '../settings/gym-currency.js';
import { catalogAudit, catalogMissing, checkCatalogCurrency, validateTaxes as validateCatalogTaxes, type CatalogOptions } from '../billing/catalog.js';
import messages from '../../../../../locales/en/privates/packs.json' with { type: 'json' };

const t = createTranslator({ 'privates/packs': messages });
type PackRow = typeof privateLessonPacks.$inferSelect;

export const packText = t;
const missing = <T>(row: T | undefined): T => catalogMissing(row, t('privates/packs:notFound'));
export function lessonTypeInactive(): never {
  throw new AppError('conflict', t('privates/packs:lessonTypeInactive'), { reason: ['lesson_type_inactive'] });
}
const present = ({ gymId: _gymId, createdAt: _createdAt, ...row }: PackRow, lessonTypeName: string, taxRateIds: readonly string[]) =>
  c.privatePackSchema.parse({ ...row, lessonTypeName, taxRateIds });

/** The pack's tax rate IDs, in ID order. */
export async function packTaxIds(tx: Transaction, packIds: readonly string[]) {
  if (!packIds.length) return [];
  return tx.select({ packId: privateLessonPackTaxRates.packId, taxRateId: privateLessonPackTaxRates.taxRateId })
    .from(privateLessonPackTaxRates).where(inArray(privateLessonPackTaxRates.packId, [...packIds])).orderBy(asc(privateLessonPackTaxRates.taxRateId));
}
/** Share-locks the lesson type, so archiving it waits for this transaction; 404 when it isn't the gym's. */
export async function lockLessonType(tx: Transaction, lessonTypeId: string) {
  return missing((await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, lessonTypeId)).for('share'))[0]);
}

/**
 * The private lesson pack catalog, apart from class packs. Edits, tax links and audits commit together; nothing is sold or
 * granted here. A pack's lesson type must be active when the pack is created, moved to another type or restored.
 */
export function createPrivatePackCatalogService(options: CatalogOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, settings = options.settings ?? gymSettingsAccessor;
  const taxIds = async (tx: Transaction, packId: string) => (await packTaxIds(tx, [packId])).map(row => row.taxRateId);
  // Rates are share-locked in ID order before the pack's links are read, so a confirmed tax archive can't be undone by a waiting edit.
  const validateTaxes = (tx: Transaction, ids: readonly string[], existing?: () => Promise<readonly string[]>) =>
    validateCatalogTaxes(tx, ids, existing, { missing: t('privates/packs:taxNotFound'), inactive: t('privates/packs:taxInactive') });
  async function currency(gymId: string, value: string) {
    checkCatalogCurrency(value, (await settings.get(gymId)).currency, t('privates/packs:currencyMismatch'));
  }
  return {
    async list(gymId: string, input: unknown) {
      const query = c.privatePackListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        const where = and(query.active === undefined ? undefined : eq(privateLessonPacks.active, query.active),
          query.lessonTypeId === undefined ? undefined : eq(privateLessonPacks.lessonTypeId, query.lessonTypeId));
        const total = await tx.$count(privateLessonPacks, where);
        const rows = await tx.select({ pack: privateLessonPacks, lessonTypeName: privateLessonTypes.name }).from(privateLessonPacks)
          .innerJoin(privateLessonTypes, eq(privateLessonTypes.id, privateLessonPacks.lessonTypeId)).where(where)
          .orderBy(asc(privateLessonPacks.name), asc(privateLessonPacks.id)).limit(query.limit).offset(query.offset);
        const links = await packTaxIds(tx, rows.map(row => row.pack.id));
        return { data: rows.map(row => present(row.pack, row.lessonTypeName,
          links.filter(link => link.packId === row.pack.id).map(link => link.taxRateId))),
          pagination: { limit: query.limit, offset: query.offset, total } };
      });
    },
    async get(gymId: string, id: string) {
      return scope(gymId, async tx => {
        const row = missing((await tx.select({ pack: privateLessonPacks, lessonTypeName: privateLessonTypes.name }).from(privateLessonPacks)
          .innerJoin(privateLessonTypes, eq(privateLessonTypes.id, privateLessonPacks.lessonTypeId))
          .where(eq(privateLessonPacks.id, c.idSchema.parse(id))))[0]);
        return present(row.pack, row.lessonTypeName, await taxIds(tx, id));
      });
    },
    async create(context: MutationContext, input: c.CreatePrivatePackRequest) {
      const { taxRateIds, ...data } = c.createPrivatePackRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        // Read under the gym row's share lock, so a currency change can't commit between this check and the insert.
        checkCatalogCurrency(data.currency, await lockGymCurrency(tx, context.gymId), t('privates/packs:currencyMismatch'));
        const type = await lockLessonType(tx, data.lessonTypeId);
        await validateTaxes(tx, taxRateIds);
        if (!type.active) lessonTypeInactive();
        const now = clock.now();
        const row = (await tx.insert(privateLessonPacks).values({ ...data, id: uuidv7(now.getTime()), gymId: context.gymId, createdAt: now })
          .returning())[0]!;
        if (taxRateIds.length) await tx.insert(privateLessonPackTaxRates).values(taxRateIds.map(taxRateId =>
          ({ id: uuidv7(now.getTime()), gymId: context.gymId, packId: row.id, taxRateId, createdAt: now })));
        const result = present(row, type.name, [...taxRateIds].sort());
        await catalogAudit(tx, context, clock, 'privates.pack.created', 'private_lesson_pack', row.id, undefined, result);
        return result;
      });
    },
    async update(context: MutationContext, id: string, input: c.UpdatePrivatePackRequest) {
      const { revision, taxRateIds, ...changes } = c.updatePrivatePackRequestSchema.parse(input);
      if (changes.currency !== undefined) await currency(context.gymId, changes.currency);
      return scope(context.gymId, async tx => {
        const before = missing((await tx.select().from(privateLessonPacks).where(eq(privateLessonPacks.id, c.idSchema.parse(id))).for('update'))[0]);
        // Re-parse with the stored currency, so an amount-only edit is held to the currency's charge step too.
        const price = c.updatePrivatePackRequestSchema.safeParse({ ...changes, revision, currency: changes.currency ?? before.currency });
        if (!price.success) throw new AppError('invalid_request', price.error.issues[0]!.message);
        const type = await lockLessonType(tx, changes.lessonTypeId ?? before.lessonTypeId), moved = type.id !== before.lessonTypeId;
        const beforeType = moved
          ? missing((await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, before.lessonTypeId)))[0]) : type;
        const beforeTaxes = taxRateIds === undefined ? await taxIds(tx, id) : await validateTaxes(tx, taxRateIds, () => taxIds(tx, id));
        const restored = changes.active === true && !before.active;
        if ((moved || restored) && !type.active) lessonTypeInactive();
        const guard = revisionGuard(privateLessonPacks.revision, revision);
        const row = assertRevised(await tx.update(privateLessonPacks).set({ ...changes, revision: guard.next })
          .where(and(eq(privateLessonPacks.id, id), guard.matches)).returning());
        if (taxRateIds !== undefined) {
          await tx.delete(privateLessonPackTaxRates).where(eq(privateLessonPackTaxRates.packId, id));
          const now = clock.now();
          if (taxRateIds.length) await tx.insert(privateLessonPackTaxRates).values(taxRateIds.map(taxRateId =>
            ({ id: uuidv7(now.getTime()), gymId: context.gymId, packId: id, taxRateId, createdAt: now })));
        }
        const result = present(row, type.name, taxRateIds === undefined ? beforeTaxes : await taxIds(tx, id));
        await catalogAudit(tx, context, clock, 'privates.pack.updated', 'private_lesson_pack', id, present(before, beforeType.name, beforeTaxes), result);
        return result;
      });
    },
  };
}
export type PrivatePackCatalogService = ReturnType<typeof createPrivatePackCatalogService>;
